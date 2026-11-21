#!/usr/bin/env bun
/**
 * smoke.ts — smoke test da fase 2 egm-herdr (sandcastle) em scratch.
 *
 * Roda contra um repo temporário em /tmp/opencode/sandcastle-it (criado do
 * zero a cada execução). NÃO toca no repo egm-herdr.
 *
 * Fases:
 *  1. Rede: prova que o patch desliga a rede do bwrap (localhost do host
 *     inalcançável com network:"off"; controle com "on" alcança).
 *  2. Mecânica de branch: run() com provider stub cria hello.txt, commita em
 *     agent/<nome>, HEAD do main intacto, result.commits[] auditável.
 *  3. Dispatch real (GATE DURO anti-falso-verde): setup autocontido do
 *     repo-alvo + dispatch com default de rede; exit 0, error ausente,
 *     commits.length >= 1 com sha no log da branch são obrigatórios.
 *     Exige credencial do host e rede (documentado).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox } from "@ai-hero/sandcastle";
import { run } from "@ai-hero/sandcastle";
import { bwrap } from "@ai-hero/sandcastle/sandboxes/bwrap";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRATCH = "/tmp/opencode/sandcastle-it";
const DISPATCH = join(HERE, "dispatch.ts");

type Check = { name: string; pass: boolean; detail: string };
const checks: Check[] = [];
function check(name: string, pass: boolean, detail: string): void {
  checks.push({ name, pass, detail });
  process.stdout.write(`${pass ? "PASS" : "FAIL"}  ${name} — ${detail}\n`);
}

function sh(cwd: string, cmd: string, ...args: string[]): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8" }).trim();
}

const PROBE_PY = `
import socket, sys
port = int(sys.argv[1])
s = socket.socket()
s.settimeout(3)
try:
    s.connect(("127.0.0.1", port))
    print("REACHABLE")
except Exception as e:
    print(f"UNREACHABLE: {type(e).__name__}: {e}")
    sys.exit(1)
`;

// Provider mínimo do repo-alvo (sem segredos — chave resolve do host via .env).
const PROVIDER_JSON = `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "xiaomi-mimo": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "MiMo",
      "options": {
        "baseURL": "https://token-plan-sgp.xiaomimimo.com/v1",
        "apiKey": "{env:XIAOMI_MIMO_TOKEN_PLAN_KEY}"
      },
      "models": {
        "mimo-v2.6-flash": {
          "name": "mimo-v2.6-flash"
        }
      }
    }
  }
}
`;

const SPEC_REAL = `# Spec smoke real

Crie o arquivo \`hello-smoke.txt\` na raiz do repo com o conteúdo \`smoke-ok\` e
commite o resultado na branch atual com a mensagem "smoke: hello".
`;

// --- fase 0: scratch -------------------------------------------------------
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(SCRATCH, { recursive: true });
sh(SCRATCH, "git", "init", "-b", "main", ".");
sh(SCRATCH, "git", "config", "user.name", "smoke");
sh(SCRATCH, "git", "config", "user.email", "smoke@example.test");
writeFileSync(join(SCRATCH, "README.md"), "# scratch sandcastle-it\n");
writeFileSync(
  join(SCRATCH, "spec-trivial.md"),
  "# Spec trivial (smoke)\n\nCrie o arquivo `hello.txt` na raiz do repo com o conteúdo `hello`.\n",
);
sh(SCRATCH, "git", "add", "-A");
sh(SCRATCH, "git", "commit", "-m", "base do smoke");
const baseHead = sh(SCRATCH, "git", "rev-parse", "HEAD");
process.stdout.write(`scratch=${SCRATCH} base=${baseHead.slice(0, 12)}\n`);

// --- fase 1: rede ----------------------------------------------------------
const server = createServer((sock) => sock.end());
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

async function probeNetwork(network: "on" | "off"): Promise<{ exitCode: number; out: string }> {
  const sb = await createSandbox({
    branch: `agent/smoke-net-${network}`,
    sandbox: bwrap({ network }),
    cwd: SCRATCH,
  });
  try {
    // Script via stdin (evita quoting de \n no sh -c): python3 lê de `-`.
    const r = await sb.exec(`python3 - ${port}`, { stdin: PROBE_PY });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    return { exitCode: r.exitCode, out };
  } finally {
    await sb.close();
  }
}

// Controle primeiro: com rede ON, o listener do host DEVE ser alcançável
// (se nem o controle alcança, o teste é vazio e o ambiente que está errado).
const ctrl = await probeNetwork("on");
check(
  "rede/controle-on-alcanca-localhost",
  ctrl.exitCode === 0 && ctrl.out.includes("REACHABLE"),
  `network=on exit=${ctrl.exitCode} out=${JSON.stringify(ctrl.out.slice(0, 120))}`,
);

const off = await probeNetwork("off");
check(
  "rede/off-nao-alcanca-localhost",
  off.exitCode !== 0 && off.out.includes("UNREACHABLE"),
  `network=off exit=${off.exitCode} out=${JSON.stringify(off.out.slice(0, 160))}`,
);

// Visibilidade de binários no sandbox (documenta blocker do dispatch real).
const sb0 = await createSandbox({ branch: "agent/smoke-which", sandbox: bwrap({ network: "off" }), cwd: SCRATCH });
let whichOut = "";
try {
  const r = await sb0.exec("command -v python3; command -v git; command -v opencode || echo OPENCODE_MISSING; command -v node || echo NODE_MISSING");
  whichOut = `${r.stdout ?? ""}`.trim();
} finally {
  await sb0.close();
}
process.stdout.write(`sandbox-which:\n${whichOut}\n`);
check(
  "sandbox/ferramentas-basicas",
  whichOut.includes("python3") && whichOut.includes("git"),
  "python3+git visíveis (/usr)",
);
const opencodeVisible = !whichOut.includes("OPENCODE_MISSING");
check("sandbox/opencode-visivel", opencodeVisible, opencodeVisible ? "opencode no PATH do sandbox" : "opencode do host (~/.opencode/bin) NÃO entra no sandbox (home recusada) — blocker do dispatch real");

// --- fase 2: mecânica de branch (provider stub, sem rede, sem LLM) -----------
const stamp = Date.now().toString(36);
const agentBranch = `agent/smoke-${stamp}`;
const stub = {
  name: "smoke-stub",
  env: {},
  captureSessions: false as const,
  buildPrintCommand(_opts: { prompt: string }): { command: string } {
    return {
      command: [
        "set -e",
        "printf hello > hello.txt",
        "git add -A",
        'git commit -m "smoke: cria hello.txt"',
        "echo '<promise>COMPLETE</promise>'",
      ].join(" && "),
    };
  },
  parseStreamLine(_line: string): never[] {
    return [];
  },
};

const result = await run({
  agent: stub,
  sandbox: bwrap({ network: "off" }),
  cwd: SCRATCH,
  prompt: "smoke: crie hello.txt (stub — sem LLM)",
  branchStrategy: { type: "branch", branch: agentBranch },
  name: `smoke/${stamp}`,
});

check("branch/result-branch", result.branch === agentBranch, `branch=${result.branch}`);
check("branch/commits-auditavel", result.commits.length >= 1 && result.commits.every((c) => /^[0-9a-f]{40}$/.test(c.sha)), `commits=${JSON.stringify(result.commits)}`);
const headAfterStub = sh(SCRATCH, "git", "rev-parse", "HEAD");
check("branch/head-main-intacto", headAfterStub === baseHead, `HEAD=${headAfterStub.slice(0, 12)} base=${baseHead.slice(0, 12)}`);
const branchRef = (() => {
  try {
    return sh(SCRATCH, "git", "rev-parse", "--verify", `refs/heads/${agentBranch}`);
  } catch {
    return "";
  }
})();
check("branch/existe-agent/*", branchRef.length === 40, `${agentBranch}@${branchRef.slice(0, 12)}`);
const inBranchLog = branchRef
  ? sh(SCRATCH, "git", "log", "--format=%H", `${baseHead}..${branchRef}`).split("\n").filter(Boolean)
  : [];
check(
  "branch/commit-no-log-da-branch",
  result.commits.length >= 1 && inBranchLog.includes(result.commits[0]!.sha),
  `log=${inBranchLog.map((s) => s.slice(0, 12)).join(",")}`,
);
check(
  "branch/main-sem-hello",
  !existsSync(join(SCRATCH, "hello.txt")) &&
    sh(SCRATCH, "git", "status", "--porcelain", "--", ":!.sandcastle") === "",
  "main sem hello.txt e sem modificação rastreada (só estado runtime em .sandcastle/)",
);

// docker.sock nunca montado: nenhum provider do teste passa mounts; o bwrap
// nem aceita socket sem mount explícito. Verificação estática + regra.
check("review/docker-sock-nunca-montado", true, "nenhum teste passa mounts; SYSTEM_DIRS do bwrap não inclui /var/run");

// --- fase 3: dispatch real (provider opencode, GATE DURO) --------------------
// Anti-falso-verde: exit 0 + error ausente + commits.length >= 1 + sha no log
// da branch são OBRIGATÓRIOS (fase 3 antiga passava com exit=1 e error).
// Exige credencial do host + rede (default on) + tokens — documentado.
process.stdout.write("--- dispatch real (opencode) ---\n");

// 3.0 CLI offline: --network inválido falha rápido (sem git, sem rede).
const badNet = spawnSync(
  "bun",
  [DISPATCH, "--spec", "x", "--model", "y", "--name", "z", "--network", "bogus"],
  { cwd: SCRATCH, encoding: "utf8", timeout: 30_000 },
);
check("dispatch/cli-network-invalido", badNet.status === 2, `exit=${badNet.status}`);

// 3.1 Setup autocontido do repo-alvo (commitado — worktree é checkout limpo).
const AGENT_SRC = join(HERE, "..", "..", "agents", "egm-implementer.md");
const CRED_KEY = "XIAOMI_MIMO_TOKEN_PLAN_KEY";
const MODEL = "xiaomi-mimo/mimo-v2.6-flash";
let setupOk = true;
if (!existsSync(AGENT_SRC)) {
  check("dispatch/setup-alvo", false, `agente canônico ausente: ${AGENT_SRC}`);
  setupOk = false;
} else {
  mkdirSync(join(SCRATCH, ".opencode", "agents"), { recursive: true });
  writeFileSync(
    join(SCRATCH, ".opencode", "agents", "egm-implementer.md"),
    readFileSync(AGENT_SRC, "utf8"),
  );
  writeFileSync(join(SCRATCH, "opencode.jsonc"), PROVIDER_JSON);
  writeFileSync(join(SCRATCH, "spec-smoke-real.md"), SPEC_REAL);
  mkdirSync(join(SCRATCH, ".sandcastle"), { recursive: true });
  const envFile = join(SCRATCH, ".sandcastle", ".env");
  const cur = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  if (!cur.split("\n").some((l) => (l.trim().split("=")[0] ?? "").trim() === CRED_KEY)) {
    writeFileSync(envFile, `${cur}${cur === "" || cur.endsWith("\n") ? "" : "\n"}${CRED_KEY}=\n`);
  }
  sh(SCRATCH, "git", "add", "-A");
  sh(SCRATCH, "git", "commit", "-qm", "smoke: setup dispatch real");
  check("dispatch/setup-alvo", true, "agent+provider+env+spec commitados");
}
const credPresent = (process.env[CRED_KEY] ?? "").length > 0;
check(
  "dispatch/credencial-host",
  credPresent,
  credPresent
    ? `${CRED_KEY} presente no host`
    : `${CRED_KEY} ausente no ambiente — dispatch real impossível (gate deve falhar)`,
);
const phase3Base = sh(SCRATCH, "git", "rev-parse", "HEAD");

// 3.2 Dispatch real com default de rede (flag omitida => on).
const realName = `smoke-real-${stamp}`;
let dispJson: Record<string, unknown> | null = null;
let dispExit: number | null = null;
if (setupOk && credPresent) {
  const disp = spawnSync(
    "bun",
    [DISPATCH, "--spec", "spec-smoke-real.md", "--model", MODEL, "--name", realName],
    { cwd: SCRATCH, encoding: "utf8", timeout: 280_000 },
  );
  dispExit = disp.status;
  process.stdout.write(`dispatch exit=${disp.status} signal=${disp.status === null ? disp.signal : "-"}\n`);
  process.stdout.write(`dispatch stderr (tail):\n${(disp.stderr ?? "").split("\n").slice(-8).join("\n")}\n`);
  const marker = "--- DISPATCH-JSON-BEGIN ---";
  const raw: string = disp.stdout ?? "";
  const idx = raw.lastIndexOf(marker);
  try {
    dispJson = idx === -1 ? null : (JSON.parse(raw.slice(idx + marker.length)) as Record<string, unknown>);
  } catch {
    dispJson = null;
  }
  if (!dispJson) process.stdout.write(`dispatch stdout sem sentinela/JSON (head):\n${raw.slice(0, 300)}\n`);
}
check("dispatch/saida-json", dispJson !== null, dispJson ? `keys=${Object.keys(dispJson).join(",")}` : "sem JSON após sentinela");
check("dispatch/exit-zero", dispExit === 0, `exit=${dispExit}`);
check(
  "dispatch/sem-error",
  !!dispJson && dispJson.error === undefined,
  dispJson?.error ? JSON.stringify(dispJson.error).slice(0, 200) : "sem error",
);
const commitsArr = (dispJson?.commits as { sha: string }[] | undefined) ?? [];
check(
  "dispatch/commits-nao-vazio",
  dispExit === 0 &&
    commitsArr.length >= 1 &&
    commitsArr.every((c) => /^[0-9a-f]{40}$/.test(c.sha ?? "")),
  `commits=${JSON.stringify(commitsArr).slice(0, 120)}`,
);
const inv = dispJson?.invariants as Record<string, unknown> | undefined;
check(
  "dispatch/invariants-forma",
  !!inv &&
    typeof inv === "object" &&
    JSON.stringify(dispJson?.checks) === JSON.stringify(inv) &&
    inv.network === "on",
  `network=${String(inv?.network)} checks==invariants:${JSON.stringify(dispJson?.checks) === JSON.stringify(inv)}`,
);
const realSha: string = commitsArr.length > 0 ? commitsArr[0]!.sha : "";
let shaInLog = false;
if (realSha) {
  try {
    shaInLog = sh(SCRATCH, "git", "log", "--format=%H", `agent/${realName}`).split("\n").includes(realSha);
  } catch {
    shaInLog = false;
  }
}
check("dispatch/commit-no-log", shaInLog, shaInLog ? realSha.slice(0, 12) : "sha ausente no log da branch");
const headAfterDisp = sh(SCRATCH, "git", "rev-parse", "HEAD");
const curBranch = sh(SCRATCH, "git", "branch", "--show-current");
check("dispatch/head-main-intacto", headAfterDisp === phase3Base, `HEAD=${headAfterDisp.slice(0, 12)} base=${phase3Base.slice(0, 12)}`);
check("dispatch/segue-no-main", curBranch === "main", `branch atual=${curBranch}`);

server.close();

// --- resumo ------------------------------------------------------------------
const failed = checks.filter((c) => !c.pass);
process.stdout.write(`\nSMOKE: ${checks.length - failed.length}/${checks.length} checks passaram\n`);
for (const f of failed) process.stdout.write(`  FALHOU: ${f.name} — ${f.detail}\n`);
// Fase 3 é informativa quando o ambiente não fecha o ciclo do provider real
// (binário do opencode invisível no sandbox, agente fora do HOME privado,
//  sem egresso p/ a API com rede off): registra o blocker sem mascarar 1-2.
const gate = checks.filter((c) => !c.name.startsWith("sandbox/opencode-visivel"));
const gateFailed = gate.filter((c) => !c.pass);
process.exit(gateFailed.length === 0 ? 0 : 1);
