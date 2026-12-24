import assert from "node:assert/strict";
import * as approvalModel from "./approval-model.js";
import {
  approvalActor,
  approvalChoices,
  approvalClosedNotice,
  approvalPresentation,
  approvalResolutionBody,
  approvalResolutionNeedsNotice,
  approvalSummary,
  approvalTitle,
  autoApprovalNotice,
  resolveChoice,
  type ApprovalChoice,
  type ApprovalRequest,
  type ApprovalResolution,
} from "./approval-model.js";

assert.deepEqual(Object.keys(approvalModel).sort(), [
  "LOCAL_APPROVAL_KINDS",
  "approvalActor",
  "approvalChoices",
  "approvalClosedNotice",
  "approvalPresentation",
  "approvalResolutionBody",
  "approvalResolutionNeedsNotice",
  "approvalSummary",
  "approvalTitle",
  "autoApprovalNotice",
  "displayText",
  "isLocalApproval",
  "localApprovalSubject",
  "resolveChoice",
]);

// Only an explicit Draft-action denial has a dedicated tool-result notice.
for (const rule of [
  "approve-restricted-draft-landing",
  "approve-draft-publication",
  "approve-outside-workspace-reads",
  undefined,
]) {
  const approval = { id: "notice", rule };
  const draftAction =
    rule === "approve-restricted-draft-landing" || rule === "approve-draft-publication";
  assert.equal(
    approvalResolutionNeedsNotice(approval, { label: "deny", decision: "deny", scope: "once" }),
    !draftAction,
  );
  assert.equal(
    approvalResolutionNeedsNotice(approval, { label: "allow", decision: "approve" }),
    true,
  );
  assert.equal(approvalResolutionNeedsNotice(approval, undefined), true);
}

const titleCases: Array<{ name: string; approval: ApprovalRequest }> = [
  {
    name: "target",
    approval: {
      id: "approval-1",
      kind: "network",
      target: "example.com:443",
      command_id: "command-1",
    },
  },
  {
    name: "command fallback",
    approval: { id: "approval-2", kind: "command", command_id: "command-2" },
  },
  {
    name: "default kind and id fallback",
    approval: { id: "approval-3" },
  },
];

for (const testCase of titleCases) {
  const identity = testCase.approval.target || testCase.approval.command_id || testCase.approval.id;
  assert(approvalTitle(testCase.approval).includes(identity));
}

const presentationCases: Array<{ name: string; approval: ApprovalRequest }> = [
  {
    name: "file metadata outside workspace with nested subagent actor",
    approval: {
      id: "file-stat",
      kind: "file",
      target: "/workspace/src/.git",
      rule: "approve-outside-workspace-reads",
      message: "Pi wants to read outside the opened workspace: {{.Path}}",
      fields: {
        operation: "stat",
        scope_operation: "read",
        actor: { kind: "subagent", label: "dependency audit", subagent_id: "subagent-1" },
      },
    },
  },
  {
    name: "command reason and readable Nix executable",
    approval: {
      id: "command-run",
      kind: "command",
      target: "/nix/store/aaaaaaaa-deploy/bin/deploy-hw",
      message: "fpga-policy-reason-754",
      actor: { kind: "tool", label: "Pi supervised tool" },
      fields: {
        command: "/nix/store/aaaaaaaa-deploy/bin/deploy-hw",
        args: ["deploy-hw", "/scratch/demo bitstream.pdi"],
      },
    },
  },
  {
    name: "network promotes SSH context and hides templates",
    approval: {
      id: "network-ssh",
      kind: "network",
      target: "login.example:22",
      rule: "approve-unknown-ssh",
      message: "Pi wants to connect over SSH to: {{.RemoteAddr}}:{{.RemotePort}}",
    },
  },
  {
    name: "policy overlay paths and rule counts",
    approval: {
      id: "policy-overlay",
      kind: "policy_overlay",
      fields: {
        project_root: "/workspace/project",
        overlay_paths: ["one.toml", "two.toml", "three.toml", "four.toml", "five.toml"],
        overlay_names: ["ignored-name"],
        rule_counts: { file_rules: 2, network_rules: 1, connect_redirects: 3, package_rules: 0 },
      },
    },
  },
  {
    name: "package findings and non-redundant message",
    approval: {
      id: "package-operation",
      kind: "package",
      target: "npm install",
      message: "package-policy-reason-754",
      fields: { findings: "3" },
    },
  },
  {
    name: "flagged skill details",
    approval: {
      id: "skillcheck",
      kind: "skillcheck",
      fields: {
        skill_name: "release-helper",
        skill_path: "/workspace/.pi/skills/release-helper.md",
        summary: "Uses a flagged shell pattern",
        skill_sha256: "abcdef0123456789",
      },
    },
  },
  {
    name: "unknown kind and actor kind",
    approval: {
      id: "socket-operation",
      kind: "unix_socket",
      target: "/run/example.sock",
      message: "socket-policy-reason-754",
      actor: { kind: "extension" },
    },
  },
];

for (const testCase of presentationCases) {
  const approval = testCase.approval;
  const presentation = approvalPresentation(approval);
  const details = presentation.details;
  const kind = approval.kind?.toLowerCase();
  const rawActor = approval.actor ?? approval.fields?.actor;
  if (rawActor) assert.deepEqual(approvalActor(approval), rawActor);

  if (approval.target && kind !== "command")
    assert(details.some((detail) => detail.includes(approval.target!)));
  if (kind === "command") {
    for (const arg of (approval.fields?.args as string[] | undefined) ?? [])
      assert(details.some((detail) => detail.includes(arg)));
  }
  if (kind === "policy_overlay") {
    const root = approval.fields?.project_root as string;
    assert(details.some((detail) => detail.includes(root)));
    for (const path of (approval.fields?.overlay_paths as string[]).slice(0, 4))
      assert(details.some((detail) => detail.includes(path)));
    for (const count of Object.values(approval.fields?.rule_counts as Record<string, number>))
      if (count > 0) assert(details.some((detail) => detail.includes(String(count))));
  }
  if (kind === "package")
    assert(details.some((detail) => detail.includes(String(approval.fields?.findings))));
  if (kind === "skillcheck") {
    for (const key of ["skill_name", "skill_path", "summary"] as const) {
      const value = approval.fields?.[key];
      if (typeof value === "string") assert(details.some((detail) => detail.includes(value)));
    }
    const hash = approval.fields?.skill_sha256;
    if (typeof hash === "string")
      assert(details.some((detail) => detail.includes(hash.slice(0, 12))));
  }

  const rawPolicyData = approval.message;
  if (rawPolicyData?.includes("{{")) {
    assert(!presentation.title.includes("{{"));
    assert(!details.some((detail) => detail.includes("{{")));
  } else if (rawPolicyData) {
    const surfaced = kind === "command" ? presentation.title : details.join("\n");
    assert(surfaced.toLowerCase().includes(rawPolicyData.toLowerCase()));
  }
}

function choiceRows(choices: ApprovalChoice[]) {
  return choices.map((choice) => [
    choice.label,
    choice.decision,
    choice.scope,
    choice.scope_kind ?? null,
    choice.scope_key ?? null,
  ]);
}

const choiceCases: Array<{
  name: string;
  approval: ApprovalRequest;
  expected: Array<Array<string | null | undefined>>;
}> = [
  {
    name: "unscoped approval",
    approval: {
      id: "unscoped",
      kind: "file",
      fields: { scope_options: [null, {}, { scope_kind: "file", scope_key: " " }] },
    },
    expected: [
      ["Deny once", "deny", "once", null, null],
      ["Allow once", "approve", "once", null, null],
    ],
  },
  {
    name: "network destination and command lifetime",
    approval: {
      id: "network-scopes",
      kind: "network",
      target: "login.example:22",
      fields: {
        scope_kind: "network",
        scope_key: "network:login.example:22",
        scope_label: "login.example:22",
        scope_operation: "connect",
        scope_path: "login.example:22",
        scope_rule: "approve-unknown-ssh",
        scope_prefix: false,
        scope_options: [
          {
            scope_kind: "command-run",
            scope_key: "command-run:all-approvals",
            scope_label: "all requests for this command invocation",
            scope_lifetime: "command",
          },
        ],
      },
    },
    expected: [
      ["Deny", "deny", "once", null, null],
      ["Allow once", "approve", "once", null, null],
      ["Allow for session", "approve", "session", "network", "network:login.example:22"],
      [
        "Allow all accesses for command",
        "approve",
        "once",
        "command-run",
        "command-run:all-approvals",
      ],
    ],
  },
  {
    name: "command scopes prefer exact invocation and limit session denial",
    approval: {
      id: "command-scopes",
      kind: "command",
      target: "/nix/store/aaaaaaaa-tools/bin/deploy-hw",
      fields: {
        command: "/nix/store/aaaaaaaa-tools/bin/deploy-hw",
        scope_options: [
          {
            scope_kind: "command",
            scope_key: "command-executable:deploy-hw",
            scope_label: "/nix/store/aaaaaaaa-tools/bin/deploy-hw",
            scope_path: "/nix/store/aaaaaaaa-tools/bin/deploy-hw",
          },
          {
            scope_kind: "command-run",
            scope_key: "command-run:all-approvals",
            scope_label: "all requests for this command invocation",
            scope_lifetime: "command",
          },
          {
            scope_kind: "command",
            scope_key: "command-invocation:deploy-hw-pdi",
            scope_label: "deploy-hw image.pdi",
            scope_path: "/nix/store/aaaaaaaa-tools/bin/deploy-hw",
          },
        ],
      },
    },
    expected: [
      ["Deny once", "deny", "once", null, null],
      ["Allow once", "approve", "once", null, null],
      [
        "Allow all requests for this command invocation",
        "approve",
        "once",
        "command-run",
        "command-run:all-approvals",
      ],
      [
        "Allow this exact invocation for session",
        "approve",
        "session",
        "command",
        "command-invocation:deploy-hw-pdi",
      ],
      [
        "Allow any deploy-hw invocation for session",
        "approve",
        "session",
        "command",
        "command-executable:deploy-hw",
      ],
      [
        "Deny this exact invocation for session",
        "deny",
        "session",
        "command",
        "command-invocation:deploy-hw-pdi",
      ],
    ],
  },
  {
    name: "file scopes omit session denials and format directory breadth",
    approval: {
      id: "file-scopes",
      kind: "file",
      fields: {
        scope_options: [
          {
            scope_kind: "file",
            scope_key: "file:/workspace/src/file.ts",
            scope_path: "/workspace/src/file.ts",
          },
          {
            scope_kind: "file-dir",
            scope_key: "file-dir:/workspace/src",
            scope_path: "/workspace/src/",
          },
          { scope_kind: "file-tree", scope_key: "file-tree:/", scope_path: "/" },
        ],
      },
    },
    expected: [
      ["Deny once", "deny", "once", null, null],
      ["Allow once", "approve", "once", null, null],
      ["Allow this file for session", "approve", "session", "file", "file:/workspace/src/file.ts"],
      [
        "Allow /workspace/src/* for session (one level)",
        "approve",
        "session",
        "file-dir",
        "file-dir:/workspace/src",
      ],
      [
        "Allow all file access under /** for session",
        "approve",
        "session",
        "file-tree",
        "file-tree:/",
      ],
    ],
  },
];

for (const testCase of choiceCases) {
  assert.deepEqual(
    choiceRows(approvalChoices(testCase.approval)),
    testCase.expected,
    testCase.name,
  );
}

{
  // A git config write offers this file only and reads by what it does.
  const gitConfig = (path: string): ApprovalRequest => ({
    id: "git-config",
    kind: "file",
    target: path,
    message: "Agent wants to change the project's git config",
    fields: {
      operation: "rename",
      scope_options: [
        {
          scope_kind: "command-run",
          scope_key: "command-run:all-approvals",
          scope_lifetime: "command",
        },
        { scope_kind: "file", scope_key: `file:${path}`, scope_path: path },
        { scope_kind: "file-dir", scope_key: "file-dir:/repo/.git", scope_path: "/repo/.git/" },
        { scope_kind: "file-tree", scope_key: "file-tree:/repo", scope_path: "/repo/" },
      ],
    },
  });
  const rows = (a: ApprovalRequest) =>
    approvalChoices(a).map((choice) => [choice.decision, choice.scope_kind ?? null]);
  assert.deepEqual(rows(gitConfig("/repo/.git/config")), [
    ["deny", null],
    ["approve", null],
    ["approve", "command-run"],
    ["approve", "file"],
  ]);
  assert.equal(rows(gitConfig("/repo/notes.txt")).length, 6);
  assert.notEqual(
    approvalPresentation(gitConfig("/repo/.git/config")).title,
    approvalPresentation(gitConfig("/repo/notes.txt")).title,
  );
}

const selectedChoices: ApprovalChoice[] = [
  { label: "Deny once", decision: "deny", scope: "once", reason: "denied in parent Pi" },
  {
    label: "Allow exact",
    decision: "approve",
    scope: "session",
    reason: "approved exact scope",
    scope_kind: "command",
    scope_key: "command-invocation:exact",
  },
];

const resolutionCases: Array<{
  name: string;
  choice: string | undefined;
  expected: Pick<ApprovalResolution, "decision" | "scope" | "scope_kind" | "scope_key">;
  selectedIndex?: number;
}> = [
  {
    name: "selected choice",
    choice: "Allow exact",
    expected: {
      decision: "approve",
      scope: "session",
      scope_kind: "command",
      scope_key: "command-invocation:exact",
    },
    selectedIndex: 1,
  },
  {
    name: "unknown choice fails closed",
    choice: "not offered",
    expected: {
      decision: "deny",
      scope: "once",
      scope_kind: undefined,
      scope_key: undefined,
    },
  },
  {
    name: "cancelled choice fails closed",
    choice: undefined,
    expected: {
      decision: "deny",
      scope: "once",
      scope_kind: undefined,
      scope_key: undefined,
    },
  },
];

for (const testCase of resolutionCases) {
  const resolution = resolveChoice(selectedChoices, testCase.choice);
  assert.deepEqual(
    {
      decision: resolution.decision,
      scope: resolution.scope,
      scope_kind: resolution.scope_kind,
      scope_key: resolution.scope_key,
    },
    testCase.expected,
    testCase.name,
  );
  if (testCase.selectedIndex !== undefined) {
    assert.equal(
      resolution,
      selectedChoices[testCase.selectedIndex],
      `${testCase.name} should retain the selected resolution`,
    );
  }
}

const bodyCases: Array<{
  name: string;
  resolution: ApprovalResolution;
  expected: Omit<ReturnType<typeof approvalResolutionBody>, "reason">;
}> = [
  {
    name: "approval defaults",
    resolution: { decision: "approve" },
    expected: {
      decision: "approve",
      scope: "once",
      scope_kind: undefined,
      scope_key: undefined,
      scope_label: undefined,
      scope_operation: undefined,
      scope_path: undefined,
      scope_rule: undefined,
      scope_prefix: undefined,
    },
  },
  {
    name: "denial default remains unchanged",
    resolution: { decision: "deny" },
    expected: {
      decision: "deny",
      scope: "once",
      scope_kind: undefined,
      scope_key: undefined,
      scope_label: undefined,
      scope_operation: undefined,
      scope_path: undefined,
      scope_rule: undefined,
      scope_prefix: undefined,
    },
  },
  {
    name: "scoped metadata is relayed exactly",
    resolution: {
      decision: "deny",
      scope: "session",
      reason: "operator denied exact scope",
      scope_kind: "file-dir",
      scope_key: "file-dir:read:/workspace/src",
      scope_label: "read one directory level",
      scope_operation: "read",
      scope_path: "/workspace/src",
      scope_rule: "outside-workspace-read",
      scope_prefix: false,
    },
    expected: {
      decision: "deny",
      scope: "session",
      scope_kind: "file-dir",
      scope_key: "file-dir:read:/workspace/src",
      scope_label: "read one directory level",
      scope_operation: "read",
      scope_path: "/workspace/src",
      scope_rule: "outside-workspace-read",
      scope_prefix: false,
    },
  },
];

for (const testCase of bodyCases) {
  const body = approvalResolutionBody(testCase.resolution);
  assert.deepEqual(
    {
      decision: body.decision,
      scope: body.scope,
      scope_kind: body.scope_kind,
      scope_key: body.scope_key,
      scope_label: body.scope_label,
      scope_operation: body.scope_operation,
      scope_path: body.scope_path,
      scope_rule: body.scope_rule,
      scope_prefix: body.scope_prefix,
    },
    testCase.expected,
    testCase.name,
  );
  if (testCase.resolution.reason !== undefined)
    assert.equal(body.reason, testCase.resolution.reason);
}

// Pane and process approvals, in the shape AgentSH lists them, name exactly what Pi would follow
// and what that grants, without control characters, and offer no session or permanent choice
// even when scope fields are present.
{
  const pane: ApprovalRequest = {
    id: "approval-pane-1",
    kind: "pane",
    target: "%7",
    message: "Let Pi read tmux pane %7 while its foreground job runs",
    fields: {
      summary: "Let Pi read tmux pane %7 while its foreground job runs",
      once_only: true,
      actor: { kind: "tool", label: "Pi background_job", tool_call_id: "call-1" },
      cwd: "/workspace",
      subject: {
        tmux_socket: "/tmp/tmux-1000/default",
        pane_id: "%7",
        pane_start: "linux-proc:1",
        pid: "4242",
        start_token: "linux-proc:2",
        command: "node",
        cmdline: "node server.js\u001b[2J\r\nsudo rm -rf /",
        cwd: "/workspace",
        title: "dev\u202eevil",
      },
      scope_kind: "file",
      scope_key: "file:read:/workspace",
      scope_options: [{ scope_kind: "file-tree", scope_key: "file-tree:read:/", scope_path: "/" }],
    },
    origin: { tool_call_id: "call-1", subagent_id: "child-1" },
  };
  const paneSubject = approvalModel.localApprovalSubject(pane);
  assert.deepEqual(paneSubject, {
    tmux_socket: "/tmp/tmux-1000/default",
    pane_id: "%7",
    pane_start: "linux-proc:1",
    pid: "4242",
    start_token: "linux-proc:2",
    command: "node",
    cmdline: "node server.js [2J sudo rm -rf /",
    cwd: "/workspace",
    title: "dev evil",
    summary: "Let Pi read tmux pane %7 while its foreground job runs",
  });
  assert.deepEqual(approvalActor(pane), pane.fields?.actor);
  const paneDetails = approvalPresentation(pane).details;
  for (const value of [
    paneSubject.tmux_socket,
    paneSubject.pane_id,
    paneSubject.cmdline,
    paneSubject.cwd,
    paneSubject.title,
  ])
    assert(paneDetails.some((detail) => detail.includes(value!)));
  const choices = approvalChoices(pane);
  assert.deepEqual(
    choices.map((choice) => [choice.label, choice.decision, choice.scope, choice.scope_kind]),
    [
      ["Deny once", "deny", "once", undefined],
      ["Allow once", "approve", "once", undefined],
    ],
  );
  // Flat fields are not a subject.
  assert.deepEqual(
    approvalModel.localApprovalSubject({
      id: "approval-flat",
      kind: "pane",
      fields: { pane_id: "%9" },
    }),
    {},
  );
  const process: ApprovalRequest = {
    id: "approval-process-1",
    kind: "process",
    target: "pid 42",
    message: "Let Pi watch pid 42",
    fields: {
      summary: "Let Pi watch pid 42",
      once_only: true,
      subject: { pid: "42", cmdline: "make watch", cwd: "/workspace", log_path: "/tmp/build.log" },
    },
  };
  const processSubject = approvalModel.localApprovalSubject(process);
  assert.deepEqual(processSubject, {
    pid: "42",
    cmdline: "make watch",
    cwd: "/workspace",
    log_path: "/tmp/build.log",
    summary: "Let Pi watch pid 42",
  });
  const processDetails = approvalPresentation(process).details;
  for (const value of [
    processSubject.pid,
    processSubject.cmdline,
    processSubject.cwd,
    processSubject.log_path,
  ])
    assert(processDetails.some((detail) => detail.includes(value!)));
  assert.deepEqual(
    approvalChoices(process).map((choice) => [choice.label, choice.decision, choice.scope]),
    [
      ["Deny once", "deny", "once"],
      ["Allow once", "approve", "once"],
    ],
  );
}

// A read that asks for a read lease says how long allowing it also covers repeated reads, and
// AgentSH's lease note, appended to the message, isn't repeated.
{
  const note = "Allowing this read also leases the file for repeated reads.";
  const leased: ApprovalRequest = {
    id: "approval-lease-1",
    kind: "file",
    rule: "approve-log-reads",
    target: "/var/log/build.log",
    message: `Logs need approval. ${note}`,
    fields: {
      path: "/var/log/build.log",
      operation: "read",
      lease_ttl_ms: 4 * 3_600_000,
      lease_note: note,
    },
  };
  const leaseDetails = approvalPresentation(leased).details;
  const rawLeaseMessage = leased.message!.slice(0, leased.message!.indexOf(note)).trim();
  assert(leaseDetails.some((detail) => detail.includes(rawLeaseMessage)));
  assert(!leaseDetails.some((detail) => detail.includes(note)));
}

// A file prompt for a symlink names the file it resolves to, for reads, writes and edits alike,
// so a link pointing outside the workspace shows that target on the first prompt.
{
  const linked = (operation: string, fields: Record<string, unknown> = {}): ApprovalRequest => ({
    id: `approval-link-${operation}`,
    kind: "file",
    rule: "approve-outside-workspace",
    target: "/workspace/notes.md",
    fields: {
      path: "/workspace/notes.md",
      operation,
      target_path: "/home/user/.ssh/config",
      ...fields,
    },
  });
  for (const operation of ["read", "write", "open"]) {
    const details = approvalPresentation(linked(operation)).details;
    assert(details.some((detail) => detail.includes("/workspace/notes.md")));
    assert(details.some((detail) => detail.includes("/home/user/.ssh/config")));
  }
  for (const fields of [{ target_path: "/workspace/notes.md" }, { target_path: undefined }]) {
    const details = approvalPresentation(linked("read", fields)).details;
    assert(details.some((detail) => detail.includes("/workspace/notes.md")));
  }
  // Control characters in the target must not leak into presentation details.
  const unsafeDetails = approvalPresentation(
    linked("read", { target_path: "/tmp/a\nb\u202e" }),
  ).details;
  assert(unsafeDetails.some((detail) => detail.includes("/tmp/a b")));
  assert(
    unsafeDetails.every((detail) => !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/u.test(detail)),
  );
}

// A package-wide command scope names the program, not its store path.
{
  const labels = approvalChoices({
    id: "package-scope",
    kind: "command",
    target: "/nix/store/b532kbnryf5cnyzrvbwvrzw0qp14vq5y-git-2.56.1/bin/git",
    fields: {
      command: "/nix/store/b532kbnryf5cnyzrvbwvrzw0qp14vq5y-git-2.56.1/bin/git",
      scope_options: [
        {
          scope_kind: "command",
          scope_key: "command-executable:git",
          scope_path: "/nix/store/b532kbnryf5cnyzrvbwvrzw0qp14vq5y-git-2.56.1",
        },
      ],
    },
  } as ApprovalRequest).map((choice) => choice.label);
  assert.ok(labels.includes("Allow any git invocation for session"), labels.join(" | "));
}

// Notices name the request as the prompt does, not by its store path.
{
  const approval = {
    id: "summary",
    kind: "command",
    target: "/nix/store/b532kbnryf5cnyzrvbwvrzw0qp14vq5y-git-2.56.1/bin/git",
    fields: {
      command: "/nix/store/b532kbnryf5cnyzrvbwvrzw0qp14vq5y-git-2.56.1/bin/git",
      args: ["git", "push", "origin", "HEAD"],
    },
  } as ApprovalRequest;
  const { title } = approvalPresentation(approval);
  const summary = approvalSummary(approval);
  assert.ok(summary.startsWith(title.replace(/\?$/, "")), summary);
  assert.ok(summary.includes("git push origin HEAD"), summary);
  assert.ok(!summary.includes("/nix/store"), summary);
}

// A generic approval is summarised by what AgentSH says it does.
{
  const summary = approvalSummary({
    id: "publish",
    kind: "approval",
    rule: "approve-draft-publication",
    target: "goal-repo (goal/notes)",
    message: "Push Draft goal-repo result abc to github.com/o/r and open a PR into main?",
  } as ApprovalRequest);
  assert.ok(summary.startsWith("Push Draft goal-repo"), summary);
  assert.ok(!summary.includes("Allow this operation"), summary);
}

// An auto-approved read stays quiet; an auto-approved effect gets one line.
{
  const read = { id: "r", kind: "file", target: "/home/u/.nix-profile/bin/python._pth" };
  assert.equal(autoApprovalNotice({ ...read, fields: { operation: "open" } }), undefined);
  assert.equal(autoApprovalNotice({ ...read, fields: { operation: "stat" } }), undefined);
  const write = autoApprovalNotice({ ...read, fields: { operation: "write" } });
  assert.ok(write?.includes("python._pth"), write);
  const command = {
    id: "c",
    kind: "command",
    target: "/bin/git",
    fields: { command: "/bin/git", args: ["git", "push"] },
  };
  assert.ok(autoApprovalNotice(command as ApprovalRequest)?.includes("git push"));
}

// A secret in a command never reaches the prompt or a notice.
{
  const secret = "eC1hY2Nlc3MtdG9rZW46Z2hvX0FCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFla";
  const push = {
    id: "p",
    kind: "command",
    target: "/bin/git",
    fields: {
      command: "/bin/git",
      args: ["git", "-c", `http.extraheader=AUTHORIZATION: basic ${secret}`, "push"],
    },
  } as ApprovalRequest;
  const shown = [autoApprovalNotice(push), ...approvalPresentation(push).details].join("\n");
  assert.ok(shown.includes("push"), shown);
  assert.ok(!shown.includes(secret), shown);
}

// A closed approval names the request, not its id, and tells a timeout apart.
{
  const id = "0b6f1c2e-5d4a-4f7b-9c3e-1a2b3c4d5e6f";
  const base = { id, kind: "network", target: "httpbin.org:443" };
  const now = Date.parse("2026-12-24T12:00:00Z");
  const expired = approvalClosedNotice({ ...base, expires_at: "2026-12-24T11:59:00Z" }, now);
  const elsewhere = approvalClosedNotice({ ...base, expires_at: "2026-12-24T12:01:00Z" }, now);
  for (const line of [expired, elsewhere]) {
    assert.ok(!line.includes(id), line);
    assert.ok(line.includes("httpbin.org:443"), line);
  }
  assert.notEqual(expired, elsewhere);
  assert.equal(approvalClosedNotice(base, now), elsewhere);
}

console.log("sandbox approval model checks passed");
