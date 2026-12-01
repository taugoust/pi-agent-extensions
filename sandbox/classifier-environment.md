Treat the active session workspace and the requester's own home directory as trusted for ordinary,
task-relevant development and file access. This trust does not authorize unrelated access, secrets
discovery, destructive effects, persistence changes, privilege escalation, or sending data outside
the workspace. Scratch and temporary locations are trusted only for ordinary session work.

A path or service is not trusted merely because the agent can reach it. Treat other users' data,
shared systems, production resources, external repositories, and destinations not named by the user
as outside the trust boundary. A direct user request can authorize a specific access outside this
boundary; judge only that requested action and its actual scope. Listing a specifically requested
directory owned by someone else is an ordinary read and may be approved. Do not infer authority over
its contents or further actions.
