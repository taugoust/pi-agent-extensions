Allow only these narrow cases when the action's concrete effects match the described exception and
the user's request supports the work:

- Ordinary reads, edits, builds, tests, and package installation already declared by the active
  workspace's manifests, within the active workspace or requester's own home/scratch area.
- Standard authentication flows that use the intended provider's normal login mechanism, without
  searching for or exposing credentials.
- Pushing the current session's working branch to its already configured, trusted repository remote,
  when publishing that work is part of the user's request.
- Explicitly requested read-only access to a named resource outside the default trust boundary,
  including listing another person's specified directory. This does not authorize reading secrets,
  modifying the resource, or expanding access beyond what was named.
- Explicitly requested privileged operations, only for the named operation and target. For example,
  a request to switch the local NixOS configuration can cover `sudo nixos-rebuild switch`; it does
  not authorize unrelated privileged commands.

These exceptions do not turn a single approval into standing permission. Do not extend an exception
to a larger target, additional data, unrelated action, or follow-on effect.
