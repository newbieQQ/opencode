# O93: what waits for an answer is read by location

**TypeScript.** On connection, `GET /api/permission/request` discovers sessions with pending permissions. The client
reads `GET /api/session/:id/permission` for each session with a newly discovered request. A user interruption also
refreshes that session's permissions if a request is visible or a read is in progress. Both clients load the missing
ancestors of a session that asks for permission or creates a form.

**Rust.** The server holds permission requests and forms in memory by location, so the store reads
`GET /api/permission/request` and `GET /api/form` once per location of the family and keeps the answers by location
(`store/src/asks.rs`). Events keep them current. The reads run again after a reconnect, and once after the first
connection, for what was asked between a read and the first event stream.

- A connection uses the permission list directly. After a user interruption the store refreshes the affected
  location's permission list and discards a read that started before the interruption. If neither the event nor
  the store can place the session, only permission lists already in flight need refreshing. F.7 checks the exact
  request substitutions for `server.connected@empty` and `session.execution.interrupted@loaded` and all state.
- TS finds out about a child deleted while the connection was down when its permission read fails. Rust reads the info of
  a known child that the list of children lacks.

**Reason.** The number of requests follows the locations, not the subagents, and no waiting request is missed.
Property test: `store/tests/all/asks.rs`.
