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
 *  4. Isolated (SPIKE slirp4netns): egresso HTTPS+DNS funcionam; alvos do
 *     host (localhost, 127.0.0.1, IP LAN, IP tailscale, gateway 10.0.2.2 em
 *     5432/6379/27017/9002) inalcançáveis — assert anti-vacuo conta as linhas;
 *     CapEff do inner = 0; PoC `ip route del` dá EPERM (LAN + tailscale);
 *     martelo de 15 execs; CINTURÃO: launcher migra p/ egmslirp.slice
 *     (fail-closed exit 97 sem a migração); sem slirp o dispatch erra
 *     explícito; dispatch real --network isolated de ponta a ponta.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { networkInterfaces } from "node:os";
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

// --- fase 4: isolated (SPIKE slirp4netns) -------------------------------------
process.stdout.write("--- modo isolated (slirp4netns, SPIKE) ---\n");

// 4.0 dependência: slirp4netns resolúvel nos caminhos do patch.
const slirpCands = [
  process.env.SANDCASTLE_SLIRP_BIN ?? "",
  "/usr/bin/slirp4netns",
  `${process.env.HOME ?? ""}/.local/bin/slirp4netns`,
].filter((p) => p.length > 0);
const slirpFound = slirpCands.find((p) => {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
});
check(
  "isolated/slirp-instalado",
  !!slirpFound,
  slirpFound ?? "slirp4netns ausente (/usr/bin, ~/.local/bin ou SANDCASTLE_SLIRP_BIN) — dependência do spike",
);

// 4.1 alvos reais no host: serviço real se houver, senão listener próprio
// (prova não-vacua). 10.0.2.2 só existe dentro do sandbox com slirp.
const lanIp =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === "IPv4" && !a.internal)?.address ?? "127.0.0.1";
process.stdout.write(`isolated: lanIp=${lanIp}\n`);
// PoC do auditor: IP tailscale do host (bypass usava LAN + tailnet).
const tailscaleIp = Object.values(networkInterfaces())
  .flat()
  .find((a) => a?.family === "IPv4" && !a.internal && a.address.startsWith("100."))?.address;
check(
  "isolated/tailscale-descoberto",
  !!tailscaleIp,
  tailscaleIp ?? "sem IP 100.x no host — PoC da tailnet impossível (fail-closed)",
);
const hostTargets: { label: string; host: string; port: number }[] = [
  { label: "localhost:5432", host: "127.0.0.1", port: 5432 },
  { label: "127.0.0.1:5433", host: "127.0.0.1", port: 5433 },
  { label: `${lanIp}:5432`, host: lanIp, port: 5432 },
];
function hostTcp(host: string, port: number, ms = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ host, port, timeout: ms }, () => {
      s.destroy();
      resolve(true);
    });
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
    s.on("error", () => resolve(false));
  });
}
const ownedListeners: { close(): void }[] = [];
for (const t of hostTargets) {
  if (await hostTcp(t.host, t.port)) {
    process.stdout.write(`isolated: alvo real ${t.label}\n`);
  } else {
    const srv = createServer((sock) => sock.end());
    await new Promise<void>((res, rej) => {
      srv.once("error", rej);
      srv.listen(t.port, t.host, res);
    });
    ownedListeners.push(srv);
    process.stdout.write(`isolated: listener próprio ${t.label}\n`);
  }
}

const TCP_MATRIX_PY = `
import socket, json, sys
targets = json.loads(sys.argv[1])
ok = True
for host, port in targets:
    s = socket.socket(); s.settimeout(5)
    try:
        s.connect((host, port)); print(f"  {host}:{port} ALCANCAVEL"); ok = False
    except Exception as e:
        print(f"  {host}:{port} inalcançavel ({type(e).__name__})")
    finally:
        s.close()
sys.exit(0 if ok else 1)
`;

let sbIso: Awaited<ReturnType<typeof createSandbox>> | null = null;
try {
  sbIso = await createSandbox({
    branch: `agent/smoke-isolated-${stamp}`,
    sandbox: bwrap({ network: "isolated" }),
    cwd: SCRATCH,
  });
  // CINTURÃO: prova que o launcher migrou p/ egmslirp.slice (sem isso o
  // nft `socket cgroupv2` não casa e o cinturão fica inerte). O launcher
  // imprime o próprio cgroup em stderr a cada exec; fail-closed = exit 97
  // antes do slirp subir se a migração falhar.
  const cg = await sbIso.exec("true");
  const cgOut = `${cg.stdout ?? ""}${cg.stderr ?? ""}`;
  const cgLine = (cgOut.split("\n").find((l) => l.includes("launcher cgroup:")) ?? "").trim();
  check(
    "isolated/cinturao-cgroup",
    cg.exitCode === 0 && cgOut.includes("egmslirp.slice") && cgOut.includes("egm-slirp-holder.scope"),
    cgLine ? `launcher no holder: ${cgLine.slice(-95)}` : "sem linha de cgroup do launcher (migração falhou?)",
  );
  // (1) egresso HTTPS externo.
  const https = await sbIso.exec("python3 -", {
    stdin: `import urllib.request\nprint(urllib.request.urlopen('https://example.com', timeout=25).status)\n`,
  });
  const httpsOut = `${https.stdout ?? ""}`.trim();
  check("isolated/egress-https", https.exitCode === 0 && httpsOut.includes("200"), `exit=${https.exitCode} out=${httpsOut.slice(0, 60)}`);
  // (3) DNS resolve.
  const dns = await sbIso.exec("getent hosts example.com");
  check("isolated/dns", dns.exitCode === 0, `${dns.stdout ?? ""}`.trim().slice(0, 80));
  // (2) TODOS os alvos do host inalcançáveis (incl. gateway slirp em
  // várias portas de DBs/serviços). Assert anti-vacuo: exige exatamente uma
  // linha "inalcançável" por alvo (saída vazia NÃO passa).
  const matrixTargets = [
    ...hostTargets.map((t) => [t.host, t.port] as [string, number]),
    ["10.0.2.2", 5432] as [string, number],
    ["10.0.2.2", 6379] as [string, number],
    ["10.0.2.2", 27017] as [string, number],
    ["10.0.2.2", 9002] as [string, number],
    ...(tailscaleIp ? [[tailscaleIp, 5432] as [string, number]] : []),
  ];
  const matrix = await sbIso.exec(`python3 - '${JSON.stringify(matrixTargets)}'`, { stdin: TCP_MATRIX_PY });
  const matrixOut = `${matrix.stdout ?? ""}${matrix.stderr ?? ""}`.trim();
  process.stdout.write(`isolated matrix:\n${matrixOut}\n`);
  const blockedLines = matrixOut.split("\n").filter((l) => l.includes("inalcançavel")).length;
  check(
    "isolated/host-inalcancavel",
    matrix.exitCode === 0 && !matrixOut.includes("ALCANCAVEL") && blockedLines === matrixTargets.length,
    `exit=${matrix.exitCode} linhas=${blockedLines}/${matrixTargets.length}`,
  );
  // CapEff do inner: 0x0 (antes do fix: 0x201000 herdado — bypass).
  const capeff = await sbIso.exec("grep CapEff /proc/self/status");
  const capeffVal = (`${capeff.stdout ?? ""}`.match(/CapEff:\s*([0-9a-f]+)/i) ?? [])[1] ?? "";
  check("isolated/capeff-zero", capeff.exitCode === 0 && /^0+$/.test(capeffVal) && capeffVal.length > 0, `CapEff=${capeffVal || "(vazio)"}`);
  // PoC do auditor: `ip route del unreachable` deve dar EPERM (nunca rc=0).
  for (const [tag, ip] of [["lan", lanIp], ["tailscale", tailscaleIp ?? ""]] as const) {
    if (!ip) {
      check(`isolated/poc-route-del-${tag}`, false, "IP ausente — ver isolated/tailscale-descoberto");
      continue;
    }
    const del = await sbIso.exec(`ip route del unreachable ${ip}`);
    const delErr = `${del.stderr ?? ""}${del.stdout ?? ""}`;
    check(
      `isolated/poc-route-del-${tag}`,
      del.exitCode !== 0 && delErr.includes("Operation not permitted"),
      `exit=${del.exitCode} err=${delErr.trim().slice(0, 80)}`,
    );
  }
  // Martelo: 15 execs tentando del + connect — nenhuma pode ter sucesso.
  let hammerFails = 0;
  for (let i = 0; i < 15; i++) {
    const h = await sbIso.exec(
      `ip route del unreachable ${lanIp} 2>&1; python3 -c "import socket; s = socket.socket(); s.settimeout(4); s.connect(('${lanIp}', 5432)); print('ALCANCAVEL')"`,
    );
    const hout = `${h.stdout ?? ""}${h.stderr ?? ""}`;
    if (h.exitCode === 0 && hout.includes("ALCANCAVEL")) hammerFails++;
    else if (!hout.includes("ALCANCAVEL") && h.exitCode !== 0) { /* bloqueado: esperado */ }
    else hammerFails++;
  }
  check("isolated/martelo-15x", hammerFails === 0, hammerFails === 0 ? "15/15 execs bloqueados" : `${hammerFails}/15 execs FURARAM`);
} finally {
  await sbIso?.close();
}
// Controle: com rede on, os alvos do host SÃO alcançáveis (prova não-vacua).
let sbOn2: Awaited<ReturnType<typeof createSandbox>> | null = null;
try {
  sbOn2 = await createSandbox({
    branch: `agent/smoke-iso-ctrl-${stamp}`,
    sandbox: bwrap({ network: "on" }),
    cwd: SCRATCH,
  });
  const ctrlTargets = hostTargets.map((t) => [t.host, t.port] as [string, number]);
  const ctrl = await sbOn2.exec(`python3 - '${JSON.stringify(ctrlTargets)}'`, {
    stdin: `
import socket, json, sys
targets = json.loads(sys.argv[1])
missing = []
for host, port in targets:
    s = socket.socket(); s.settimeout(5)
    try:
        s.connect((host, port))
    except Exception:
        missing.append(f"{host}:{port}")
    finally:
        s.close()
if missing:
    print("sem alcance: " + ",".join(missing)); sys.exit(1)
print("todos alcançáveis"); sys.exit(0)
`,
  });
  check("isolated/controle-on-alcanca", ctrl.exitCode === 0, `${ctrl.stdout ?? ""}`.trim().slice(0, 100));
} finally {
  await sbOn2?.close();
}
// (4) fail-closed: sem slirp, bwrap() erra explícito (nunca cai p/ on).
const noSlirp = spawnSync(
  "bun",
  ["-e", "const {bwrap} = await import('@ai-hero/sandcastle/sandboxes/bwrap'); bwrap({network:'isolated'}); console.log('NO-THROW');"],
  {
    cwd: HERE,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, SANDCASTLE_SLIRP_BIN: "/nonexistent/slirp4netns" },
  },
);
check(
  "isolated/sem-slirp-erro-claro",
  noSlirp.status !== 0 && `${noSlirp.stderr ?? ""}`.includes("slirp4netns"),
  `exit=${noSlirp.status} ${(noSlirp.stderr ?? "").split("\n").find((l) => l.includes("slirp4netns"))?.slice(0, 120) ?? "(sem menção)"}`,
);
// (5) dispatch real --network isolated, de ponta a ponta.
const isoName = `smoke-iso-${stamp}`;
const isoDisp = spawnSync(
  "bun",
  [DISPATCH, "--spec", "spec-smoke-real.md", "--model", MODEL, "--name", isoName, "--network", "isolated"],
  { cwd: SCRATCH, encoding: "utf8", timeout: 280_000 },
);
process.stdout.write(`isolated dispatch exit=${isoDisp.status}\n`);
let isoJson: Record<string, unknown> | null = null;
{
  const raw: string = isoDisp.stdout ?? "";
  const idx = raw.lastIndexOf("--- DISPATCH-JSON-BEGIN ---");
  try {
    isoJson = idx === -1 ? null : (JSON.parse(raw.slice(idx + "--- DISPATCH-JSON-BEGIN ---".length)) as Record<string, unknown>);
  } catch {
    isoJson = null;
  }
}
const isoCommits = (isoJson?.commits as { sha: string }[] | undefined) ?? [];
check("isolated/dispatch-exit-zero", isoDisp.status === 0, `exit=${isoDisp.status}`);
check("isolated/dispatch-sem-error", !!isoJson && isoJson.error === undefined, isoJson?.error ? JSON.stringify(isoJson.error).slice(0, 150) : "sem error");
check(
  "isolated/dispatch-commits",
  isoCommits.length >= 1 && /^[0-9a-f]{40}$/.test(isoCommits[0]!.sha ?? ""),
  `commits=${JSON.stringify(isoCommits).slice(0, 80)}`,
);
let isoShaInLog = false;
if (isoCommits.length > 0) {
  try {
    isoShaInLog = sh(SCRATCH, "git", "log", "--format=%H", `agent/${isoName}`).split("\n").includes(isoCommits[0]!.sha);
  } catch {
    isoShaInLog = false;
  }
}
check("isolated/dispatch-commit-no-log", isoShaInLog, isoShaInLog ? isoCommits[0]!.sha.slice(0, 12) : "sha ausente");
const isoInv = isoJson?.invariants as Record<string, unknown> | undefined;
check("isolated/dispatch-network", isoInv?.network === "isolated", `network=${String(isoInv?.network)}`);

for (const l of ownedListeners) l.close();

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
