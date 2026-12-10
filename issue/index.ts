import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ISSUE_PROMPT = `Help me report a bug from the supplied description and recent
session context.

Work out what happens, why it is a bug, and what should happen instead. Choose the owning tracker
from:
- GitHub taugoust/pi-agent-extensions
- GitHub taugoust/paseo
- GitHub taugoust/paseo-bridge-pi
- GitHub taugoust/paseo-accounts
- GitLab sys-config/nix-configuration (use glab -R sys-config/nix-configuration)
If none fits, ask me which tracker to use.

Search both open and closed issues in that tracker before drafting. If a matching issue exists,
propose commenting on it instead of creating a new issue. Confirm the bug in the code and cite the
relevant file:line. Draft a short, plain issue with a title, what happens, why, and what should
happen instead. Include the environment when relevant, such as host, Pi version, or deployed pin.
Do not add filler.

Show me the draft using the questionnaire tool before filing. Offer exactly these choices: file as
is, edit (free text), or cancel. Do not file or comment until I approve the draft or proposed
comment through the questionnaire. After it is filed or commented on, reply with the issue URL on
one line. Filing does not mean fixing.`;

export function buildIssuePrompt(description: string): string {
  const trimmed = description.trim();
  return trimmed ? `${ISSUE_PROMPT}\n\nBug description:\n${trimmed}` : ISSUE_PROMPT;
}

export default function issue(pi: ExtensionAPI) {
  pi.registerCommand("issue", {
    description: "Draft and file a bug report in your tracker",
    handler: async (args) => {
      await pi.sendUserMessage(buildIssuePrompt(args), { deliverAs: "followUp" });
    },
  });
}
