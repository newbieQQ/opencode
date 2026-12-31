const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DAY = 86400000;
const REFRESH = 5 * 60000;
const MAX_SERVERS = 8;
const WEEKS = 52;
const GAP = 2;
const pad = (value) => value < 10 ? `0${value}` : String(value);

// Gregorian calendar date from a Unix day, independent of the VM's time zone.
// March-based years keep February's leap day at the end of each four-year cycle.
function dateKey(day) {
    const z = day + 719468;
    const era = Math.floor(z / 146097);
    const d = z - era * 146097;
    const y = Math.floor((d - Math.floor(d / 1460) + Math.floor(d / 36524) - Math.floor(d / 146096)) / 365);
    const ordinal = d - (365 * y + Math.floor(y / 4) - Math.floor(y / 100));
    const m = Math.floor((5 * ordinal + 2) / 153);
    const year = y + era * 400 + (m >= 10 ? 1 : 0);
    return `${year}-${pad(m < 10 ? m + 3 : m - 9)}-${pad(ordinal - Math.floor((153 * m + 2) / 5) + 1)}`;
}

// Index zero is the capture day. Keep the first-frame record small even for a full year.
function dailyCounts(activity, today) {
    if (!Array.isArray(activity) || activity.length > WEEKS * 7) return null;
    const counts = [];
    if (!activity.length) return counts;
    const dates = new Map();
    for (let i = 0; i < WEEKS * 7; i++) dates.set(dateKey(today - i), i);
    for (const item of activity) {
        const index = dates.get(item?.date);
        if (index === undefined || !Number.isFinite(item.steps) || item.steps < 0 || item.steps % 1 !== 0) return null;
        while (counts.length <= index) counts.push(0);
        counts[index] = item.steps;
    }
    return counts;
}

function calendar(I18n, counts, today, zone, weeks, pitch, dark, caption) {
    // Start on Monday. Never fill the remaining days of the current week with zeros.
    const start = today - ((today + 3) % 7) - (weeks - 1) * 7;
    const days = [];
    let peak = 1;
    let total = 0;
    for (let day = start; day <= today; day++) {
        const date = dateKey(day);
        const count = counts?.[today - day] || 0;
        peak = Math.max(peak, count);
        total += count;
        days.push({ date, count });
    }
    const colors = dark
        ? ["surface-3", "#1c3e66", "#225ea1", "#3488da", "#79bdff"]
        : ["surface-3", "#cee5ff", "#88bfff", "#478ff0", "#1a5cc8"];
    const columns = [];
    for (let i = 0; i < days.length; i += 7) {
        const cells = [];
        for (let j = i; j < Math.min(i + 7, days.length); j++) {
            const day = days[j];
            const level = Math.ceil(4 * Math.sqrt(day.count / peak));
            cells.push(ui.box({
                key: day.date, w: "full", h: pitch - GAP, radius: 2, fill: colors[level],
                hover: counts ? "text-muted" : undefined,
                help: counts ? `${day.date} · ${I18n.T("calls", { count: day.count })} · UTC${zone}` : undefined,
            }));
        }
        columns.push(ui.col({ grow: 1, gap: GAP, h: pitch * 7 - GAP }, cells));
    }
    const grid = ui.row({ w: "full", dir: "ltr", gap: GAP, align: "start" }, columns);
    if (!caption) return grid;
    if (!counts) return ui.col({ w: "full" }, [grid, ui.box({ h: 24 })]);
    const scope = weeks >= 36 ? `${I18n.T("scope")} · ` : "";
    const summary = `${scope}${I18n.T("days", { count: days.length })} · ${I18n.T("calls", { count: total })}`;
    const footer = [ui.text(summary, { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0 })];
    if (weeks >= 30) {
        footer.push(ui.spacer());
        for (const fill of colors) footer.push(ui.box({ w: 8, h: 8, radius: 2, fill }));
    }
    return ui.col({ w: "full", gap: 8 }, [
        grid,
        ui.row({ w: "full", align: "center", gap: 4 }, footer),
    ]);
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const saved = ctx.GetService("Store").Value("activity", []);
    const System = ctx.GetService("System");
    const I18n = ctx.GetService("I18n");
    ctx.AddSlot({
        id: "activity",
        at: "new-session.header",
        render(view, props) {
            if (props.width < 172 || props.height < 450) return null;
            // Reserve the reflected wordmark, header, composer and project picker first.
            const room = props.height - props.width * 320 / 1432 - 190;
            const compact = room < 210;
            const caption = room >= 105;
            const margin = !caption ? 9 : compact ? 16 : 32;
            const weeks = Math.min(WEEKS, Math.floor(props.width / (compact ? 9 : 11)));
            const footer = caption ? 24 : 0;
            const pitch = Math.min((props.width + GAP) / weeks, (room - margin * 2 - footer) / 7);
            const frame = {
                key: "draft-activity", w: "full", h: pitch * 7 + footer, center: true,
                mt: margin, mb: margin - 32,
            };
            const message = (key) => ui.col(frame, [ui.text(I18n.T(key), { size: 12, color: "text-muted" })]);
            const now = System.Now();
            const offset = System.UtcOffset(now);
            const minutes = Math.floor(Math.abs(offset) / 60);
            const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
            const today = Math.floor((now + offset * 1000) / DAY);
            const server = props.serverStorageKey;
            const entries = saved.Get();
            let snapshot = entries.find((entry) => entry.server === server && Array.isArray(entry.counts));
            const fresh = snapshot && snapshot.zone === zone && snapshot.today === today
                && now >= snapshot.at && now - snapshot.at < REFRESH;
            const health = !fresh && Servers.Health(props.server);
            if (!Server.IsLive() || (health && !health.healthy && !health.checking)) {
                if (!snapshot) return message("offline");
            } else if (!fresh) {
                const from = (today - WEEKS * 7 + 1) * DAY - offset * 1000;
                const path = `/api/experimental/session/stats?tools=none&from=${from}&timezone=${Server.EncodeUri(zone)}`;
                const result = Server.Resource(path, Math.floor(now / REFRESH), { server: props.server });
                const counts = result.status === "ready" && dailyCounts(result.json?.data?.activity, today);
                if (counts) {
                    snapshot = { server, zone, today, at: now, counts };
                    saved.Set([snapshot, ...entries.filter((entry) => entry.server !== server)].slice(0, MAX_SERVERS));
                } else if (!snapshot && result.status !== "loading") return message("unavailable");
            }
            const version = `${server}|${snapshot?.at ?? today}|${saved.Version()}|${weeks}|${pitch}|${margin}|${view.dark}|${I18n.Locale().id}`;
            return view.Memo("calendar", version, () => ui.col(frame, [
                calendar(I18n, snapshot?.counts, snapshot?.today ?? today, snapshot?.zone ?? zone, weeks, pitch, view.dark, caption),
            ]));
        },
    });
});
