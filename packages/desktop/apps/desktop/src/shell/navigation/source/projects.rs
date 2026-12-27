//! One display identity per folder on each server. Keep the snapshot's indices so sessions
//! with historical IDs still resolve, without changing the actual project or its permissions.

use super::{App, FxHashMap, FxHashSet, NavProject, Project, Rc, ServerKey, ServerSnapshot, path};

/// The menu also needs the rows for folders currently hidden from the sidebar.
pub(in crate::shell::navigation) fn indexed_rows(s: &App, server: &ServerKey) -> Option<Rc<[NavProject]>> {
    super::super::state(s).session_cache.borrow().servers.get(server)?.projects.clone()
}

pub(super) fn indexed(s: &App, snap: &ServerSnapshot<'_>, project_sidebar: bool) -> Rc<[NavProject]> {
    let row = |p: &Project| NavProject {
        server: snap.server.clone(), id: Rc::from(p.id.as_str()), name: Rc::from(p.name.as_str()),
    };
    if !project_sidebar {
        return snap.projects.iter().map(row).collect();
    }

    // Keep an existing section key when merging aliases. Activity changes independently of
    // the project list and must never move a fold or a dragged group to a different alias.
    let order = &crate::tabs::sections::state(s).group_order;
    let collapsed = &super::super::state(s).collapsed;
    let rank = |p: &Project| {
        let key = format!("project:{}\0{}", snap.server.as_str(), p.id);
        (!collapsed.contains(&key), order.iter().position(|k| k == &key).unwrap_or(usize::MAX))
    };
    let mut folders = FxHashMap::default();
    for (i, p) in snap.projects.iter().enumerate() {
        if p.directory.is_empty() || p.id.is_empty() || p.id == "global" {
            continue;
        }
        let entry = folders.entry(path::same_directory_cow(&p.directory)).or_insert(i);
        let current = &snap.projects[*entry];
        if i != *entry && (rank(p), &p.id) < (rank(current), &current.id) {
            *entry = i;
        }
    }
    let mut names = FxHashMap::<_, Vec<_>>::default();
    for (key, &i) in &folders {
        names.entry(snap.projects[i].name.as_str()).or_default().push((i, key.as_ref()));
    }
    let mut rows: Vec<_> = snap.projects.iter().map(row).collect();
    for (name, peers) in names.into_iter().filter(|(_, peers)| peers.len() > 1) {
        // Omit a repeated basename, but keep it for custom names that share a parent.
        let omit_leaf = peers.iter().all(|&(i, _)| path::basename(&snap.projects[i].directory) == name);
        for &(i, key) in &peers {
            // A change of slash or case on Windows doesn't distinguish two drives. Compare the
            // same normalized paths used for grouping, then display the original spelling.
            let mut depth = 1 + usize::from(omit_leaf);
            let mut suffix = path::tail(key, depth);
            while suffix != key && peers.iter().any(|&(j, other)| j != i && path::tail(other, depth) == suffix) {
                depth += 1;
                suffix = path::tail(key, depth);
            }
            let path = path::tail(&snap.projects[i].directory, depth);
            let hint = if omit_leaf { path::parent(path) } else { path };
            if !hint.is_empty() { rows[i].name = Rc::from(format!("{name} · {hint}")); }
        }
    }
    for (i, p) in snap.projects.iter().enumerate() {
        if p.id != "global" && !p.id.is_empty()
            && let Some(&current) = folders.get(&path::same_directory_cow(&p.directory))
            && i != current
        {
            rows[i] = rows[current].clone();
        }
    }
    rows.into()
}

/// Sessions create their own groups. Only explicitly used folders should start out empty.
pub(super) fn seed(s: &App, snap: &ServerSnapshot<'_>, rows: &[NavProject], out: &mut Vec<NavProject>) {
    let used = if snap.is_active {
        rune::Tracked::untracked(&s.project_state.used).as_slice()
    } else {
        s.checkout.parked_used_projects(snap.server)
    };
    if used.is_empty() { return; }
    let used: FxHashSet<_> = used.iter().map(String::as_str).collect();
    let mut seen = FxHashSet::default();
    for (p, row) in snap.projects.iter().zip(rows) {
        if used.contains(p.id.as_str()) && !snap.closed.iter().any(|id| id == row.id.as_ref()) && seen.insert(&*row.id) {
            out.push(row.clone());
        }
    }
}
