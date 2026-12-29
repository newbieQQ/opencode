//! Byte gauges for memory the Rust allocator never sees: pixel buffers, IOSurfaces, GPU
//! textures, model weights mapped by a C library, or a queue you want named in a warning.
//!
//! A snapshot subtracts the counted heap and every gauge from the footprint; what's left
//! ([`crate::Snapshot::unaccounted`]) is memory nothing claims, which is where a leaked native
//! handle shows up.
//!
//! Gauges count in builds with debug assertions, or with the `release-gauges` feature;
//! otherwise every call compiles to nothing and [`gauges`] is empty.

use std::sync::atomic::{
    AtomicBool, AtomicI64, AtomicPtr,
    Ordering::{AcqRel, Acquire, Relaxed, Release},
};

/// Gauges there's room for; more still count but aren't listed.
pub const GAUGES: usize = 256;

const ON: bool = cfg!(any(debug_assertions, feature = "release-gauges"));

#[inline]
const fn clamp_i64(bytes: usize) -> i64 {
    if bytes as u128 > i64::MAX as u128 { i64::MAX } else { bytes as i64 }
}

static REGISTRY: [AtomicPtr<Gauge>; GAUGES] = [const { AtomicPtr::new(std::ptr::null_mut()) }; GAUGES];

/// Whether a [`Gauge`] tracks memory outside the Rust allocator or a breakdown of bytes already
/// counted inside `heap.live`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GaugeKind {
    /// Off-allocator native memory (pixel buffers, IOSurfaces, GPU textures, C allocations).
    /// Subtracted alongside `heap.live` by [`crate::Snapshot::unaccounted`].
    External,
    /// Rust-allocator cache/subsystem bytes already counted inside `heap.live`. Reported in
    /// [`gauges`] for breakdowns, and **not** subtracted by [`crate::Snapshot::unaccounted`].
    Heap,
}

pub struct Gauge {
    name: &'static str,
    kind: GaugeKind,
    bytes: AtomicI64,
    registered: AtomicBool,
}

impl Gauge {
    /// Creates an external (off-allocator) byte gauge subtracted by
    /// [`crate::Snapshot::unaccounted`].
    pub const fn new(name: &'static str) -> Gauge {
        Gauge { name, kind: GaugeKind::External, bytes: AtomicI64::new(0), registered: AtomicBool::new(false) }
    }

    /// Creates a Rust-heap breakdown gauge included in [`gauges`] without being subtracted again
    /// by [`crate::Snapshot::unaccounted`].
    pub const fn heap(name: &'static str) -> Gauge {
        Gauge { name, kind: GaugeKind::Heap, bytes: AtomicI64::new(0), registered: AtomicBool::new(false) }
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    pub const fn kind(&self) -> GaugeKind {
        self.kind
    }

    /// Current bytes (0 when gauges are compiled out).
    pub fn get(&self) -> i64 {
        self.bytes.load(Relaxed)
    }

    #[inline]
    pub fn add(&'static self, bytes: usize) {
        if ON {
            self.register();
            let delta = clamp_i64(bytes);
            self.bytes.try_update(Relaxed, Relaxed, |cur| Some(cur.saturating_add(delta))).ok();
        }
    }

    #[inline]
    pub fn sub(&'static self, bytes: usize) {
        if ON {
            let delta = clamp_i64(bytes);
            self.bytes.try_update(Relaxed, Relaxed, |cur| Some(cur.saturating_sub(delta))).ok();
        }
    }

    /// Replaces the total, for a size you measure rather than count.
    #[inline]
    pub fn set(&'static self, bytes: usize) {
        if ON {
            self.register();
            self.bytes.store(clamp_i64(bytes), Relaxed);
        }
    }

    /// Adds `bytes` now and subtracts them when the lease drops.
    #[inline]
    #[must_use = "the bytes are subtracted again when the lease drops"]
    pub fn track(&'static self, bytes: usize) -> Lease {
        let bytes = clamp_i64(bytes) as usize;
        self.add(bytes);
        Lease { gauge: self, bytes }
    }

    fn register(&'static self) {
        if self.registered.load(Acquire) || self.registered.swap(true, AcqRel) {
            return;
        }
        let me = std::ptr::from_ref(self).cast_mut();
        for slot in &REGISTRY {
            if slot.compare_exchange(std::ptr::null_mut(), me, Release, Relaxed).is_ok() {
                return;
            }
        }
    }
}

/// Bytes counted against a [`Gauge`] until dropped.
pub struct Lease {
    gauge: &'static Gauge,
    bytes: usize,
}

impl Lease {
    /// Creates a zero-byte lease against `gauge` without registering it until a non-zero count is
    /// stored via [`Self::set`].
    pub const fn empty(gauge: &'static Gauge) -> Lease {
        Lease { gauge, bytes: 0 }
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Updates the leased byte count to `bytes`, emitting a relaxed atomic delta only when the
    /// value changes.
    #[inline]
    pub fn set(&mut self, bytes: usize) {
        let bytes = clamp_i64(bytes) as usize;
        if bytes > self.bytes {
            self.gauge.add(bytes - self.bytes);
        } else if bytes < self.bytes {
            self.gauge.sub(self.bytes - bytes);
        }
        self.bytes = bytes;
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.gauge.sub(self.bytes);
        }
    }
}

/// Whether [`Gauge`] recording is compiled in for this build (`debug_assertions` or the
/// `release-gauges` feature).
pub const fn gauges_enabled() -> bool {
    ON
}

/// Every registered gauge, in registration order: the one place that turns a registry slot
/// back into a reference, rather than one `unsafe` block per reader.
#[allow(unsafe_code)]
fn registered() -> impl Iterator<Item = &'static Gauge> {
    REGISTRY
        .iter()
        .map(|slot| slot.load(Acquire))
        .take_while(|p| !p.is_null())
        // SAFETY: only `&'static Gauge`s are ever stored, published with Release and read with Acquire.
        .map(|p| unsafe { &*p })
}

/// `gauges`' readings, biggest first (ties by name, so the order is deterministic).
fn biggest_first(mut out: Vec<(&'static str, i64)>) -> Vec<(&'static str, i64)> {
    out.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    out
}

/// Every gauge used so far (both external and heap breakdown), biggest first.
pub fn gauges() -> Vec<(&'static str, i64)> {
    biggest_first(registered().map(|g| (g.name, g.get())).collect())
}

/// Every external ([`Gauge::new`]) gauge used so far, biggest first.
pub fn external_gauges() -> Vec<(&'static str, i64)> {
    biggest_first(
        registered().filter(|g| g.kind == GaugeKind::External).map(|g| (g.name, g.get())).collect(),
    )
}

pub(crate) fn is_heap(name: &str) -> bool {
    registered().any(|g| g.name == name && g.kind == GaugeKind::Heap)
}
