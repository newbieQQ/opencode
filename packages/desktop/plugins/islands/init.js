const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DAY = 86400000;
const WEEKS = 52;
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

function calendar(I18n, activity, today, zone, weeks, pitch, dark) {
    const values = new Map();
    for (const item of activity) {
        if (item && typeof item.date === "string" && Number.isFinite(item.steps) && item.steps >= 0) {
            values.set(item.date, item.steps);
        }
    }
    // Start on Monday. Never fill the remaining days of the current week with zeros.
    const start = today - ((today + 3) % 7) - (weeks - 1) * 7;
    const days = [];
    let peak = 1;
    let total = 0;
    for (let day = start; day <= today; day++) {
        const date = dateKey(day);
        const count = values.get(date) || 0;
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
            const calls = I18n.T("calls", { count: day.count });
            cells.push(ui.box({
                key: day.date, w: pitch - 2, h: pitch - 2, radius: 2, fill: colors[level],
                hover: "text-muted", help: `${day.date} · ${calls} · UTC${zone}`,
            }));
        }
        columns.push(ui.col({ gap: 2, h: pitch * 7 - 2 }, cells));
    }
    const scope = weeks >= 36 ? `${I18n.T("scope")} · ` : "";
    const summary = `${scope}${I18n.T("days", { count: days.length })} · ${I18n.T("calls", { count: total })}`;
    const footer = [ui.text(summary, { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0 })];
    if (weeks >= 30) {
        footer.push(ui.spacer());
        for (const fill of colors) footer.push(ui.box({ w: 8, h: 8, radius: 2, fill }));
    }
    return ui.col({ w: weeks * pitch - 2, gap: 8 }, [
        ui.row({ dir: "ltr", gap: 2, align: "start" }, columns),
        ui.row({ w: "full", align: "center", gap: 4 }, footer),
    ]);
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const System = ctx.GetService("System");
    const I18n = ctx.GetService("I18n");
    ctx.AddSlot({
        id: "activity",
        at: "new-session.header",
        render(view, props) {
            if (props.width < 172 || props.height < 450) return null;
            const pitch = props.height < 540 ? 9 : 11;
            const weeks = Math.min(WEEKS, Math.floor(props.width / pitch));
            const frame = { key: "draft-activity", w: "full", h: pitch * 7 + 24, mt: 14, center: true };
            const message = (key) => ui.col(frame, [ui.text(I18n.T(key), { size: 12, color: "text-muted" })]);
            if (!Server.IsLive()) return message("offline");
            const offset = System.UtcOffset(props.minute);
            const minutes = Math.floor(Math.abs(offset) / 60);
            const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
            const today = Math.floor((props.minute + offset * 1000) / DAY);
            const from = (today - WEEKS * 7 + 1) * DAY - offset * 1000;
            // Omit directory/project filters. A resize reuses the same server-wide response.
            const path = `/api/experimental/session/stats?tools=none&from=${from}&timezone=${Server.EncodeUri(zone)}`;
            const result = Server.Resource(path, Math.floor(props.minute / 300000), { server: props.server });
            if (result.status === "loading") return message("loading");
            const activity = result.json?.data?.activity;
            if (result.status !== "ready" || !Array.isArray(activity)) return message("unavailable");
            const version = `${props.server}|${today}|${zone}|${result.generation}|${weeks}|${pitch}|${view.dark}|${I18n.Locale().id}`;
            return view.Memo("calendar", version, () => ui.col(frame, [calendar(I18n, activity, today, zone, weeks, pitch, view.dark)]));
        },
    });
});
