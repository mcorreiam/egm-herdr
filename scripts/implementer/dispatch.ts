#!/usr/bin/env bun
/**
 * dispatch.ts — fase 2 egm-herdr (sandcastle).
 *
 * Uso EXATO:
 *   bun scripts/implementer/dispatch.ts --spec <path> --model <model> --name <agent-name>
 *
 * Comportamento:
 * - roda sandcastle run() com opencode(model, { agent: "egm-implementer",
 *   captureSessions: false }) — captura desligada por drift upstream
 *   (`opencode export/import` inexistentes no opencode >= 2.x);
 * - sandbox bwrap com rede controlada por --network (default on — decisão
 *   'rede on + endurecer DEV-ENV'; off = patch local --unshare-net;
 *   isolated = SPIKE slirp4netns sem alcance ao host, sem sudo/root — com
 *   CINTURÃO cgroup (launcher migra p/ egmslirp.slice; fail-closed exit 97
 *   sem a migração));
 * - branch strategy SEMPRE { type: "branch", branch: "agent/<name>" } —
 *   NUNCA merge-to-head automático; merge é manual e humano;
 * - prompt instrui implementação E commit (o sandcastle não auto-commita);
 * - ancora sempre na raiz do repo (git toplevel), mesmo invocado de subdir;
 * - env scrub: garante .sandcastle/.env mínimo e NUNCA inclui
 *   OPENCODE_SANDCASTL_API_KEY (chave órfã — typo local, sem consumidor);
 * - NUNCA monta /var/run/docker.sock (lista `mounts` explícita e medida);
 * - saída: sentinela + JSON em stdout:
 *   { branch, commits: [{sha}], sandbox, invariants, checks(=alias) }.
 *   Em falha, o mesmo JSON acrescido de `error` (+`hint` quando aplicável),
 *   com exit != 0.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { opencode, run, StructuredOutputError } from "@ai-hero/sandcastle";
import { bwrap } from "@ai-hero/sandcastle/sandboxes/bwrap";

const ORPHAN_KEY = "OPENCODE_SANDCASTL_API_KEY";
const AGENT = "egm-implementer";

const USAGE = `uso: bun scripts/implementer/dispatch.ts --spec <path> --model <model> --name <agent-name> [--network on|off|isolated]

  --spec <path>    caminho do spec a implementar (como aparece no prompt)
  --model <model>  modelo do provider opencode (ex: xiaomi-mimo/mimo-v2.6-flash)
  --name <name>    nome do agente: vira branch agent/<name> ([A-Za-z0-9._-]+)
  --network on|off|isolated
                   rede do sandbox (default: on — decisão 'rede on + endurecer
                   DEV-ENV'; off = --unshare-net sem --share-net;
                   isolated = SPIKE: egresso via slirp4netns sem alcance
                   ao host, sem sudo; exige slirp4netns instalado +
                   migração p/ cgroup egmslirp.slice (fail-closed exit 97
                   sem migração — ver README "cinturão")

Rede é controlada SÓ pela flag (SANDCASTLE_BWRAP_NET não é lida pelo dispatch).`;

function fail(msg: string, code = 2): never {
  process.stderr.write(`dispatch: erro: ${msg}\n${USAGE}\n`);
  process.exit(code);
}

function parseArgs(argv: string[]): {
  spec: string;
  model: string;
  name: string;
  network: "on" | "off" | "isolated";
} {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1 || i + 1 >= argv.length) return undefined;
    return argv[i + 1];
  };
  const spec = get("--spec");
  const model = get("--model");
  const name = get("--name");
  if (!spec) fail("flag --spec <path> é obrigatória");
  if (!model) fail("flag --model <model> é obrigatória");
  if (!name) fail("flag --name <agent-name> é obrigatória");
  const known = new Set(["--spec", "--model", "--name", "--network"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (known.has(a)) {
      i++; // pula o valor da flag conhecida
      continue;
    }
    if (a.startsWith("--")) fail(`flag desconhecida: ${a}`);
    else fail(`argumento posicional inesperado: ${a}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name!)) {
    fail(`--name inválido: ${JSON.stringify(name)} (permitido: [A-Za-z0-9._-]+)`);
  }
  const networkRaw = get("--network") ?? "on";
  if (networkRaw !== "on" && networkRaw !== "off" && networkRaw !== "isolated") {
    fail(`--network inválido: ${JSON.stringify(networkRaw)} (use "on", "off" ou "isolated")`);
  }
  return { spec: spec!, model: model!, name: name!, network: networkRaw };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function gitOk(cwd: string, ...args: string[]): boolean {
  try {
    execFileSync("git", args, { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Env scrub: .sandcastle/.env mínimo, sem a chave órfã.
 * Semântica upstream (EnvResolver): SÓ chaves declaradas nesse arquivo
 * chegam ao sandbox (valor do arquivo ou do host). Repo-root .env fora.
 */
function scrubEnv(cwd: string): void {
  const dir = join(cwd, ".sandcastle");
  const file = join(dir, ".env");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      file,
      [
        "# .sandcastle/.env — MÍNIMO declarado para o sandbox (fase 2 egm-herdr).",
        "# Só chaves declaradas aqui chegam ao sandbox (valor daqui ou do host).",
        `# NUNCA incluir ${ORPHAN_KEY} (chave órfã — typo local, sem consumidor).`,
        "# Descomente e preencha apenas o necessário ao agente:",
        "# ANTHROPIC_API_KEY=",
        "",
      ].join("\n"),
    );
    process.stderr.write(`dispatch: ${file} criado (template mínimo, sem segredos)\n`);
    return;
  }
  const before = readFileSync(file, "utf8");
  const lines = before.split("\n");
  const kept = lines.filter((line) => {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) return true;
    const key = t.slice(0, t.indexOf("=")).trim();
    if (key === ORPHAN_KEY) {
      process.stderr.write(
        `dispatch: scrub: removida linha com ${ORPHAN_KEY} de ${file} (chave órfã — nunca entra no sandbox)\n`,
      );
      return false;
    }
    return true;
  });
  if (kept.length !== lines.length) writeFileSync(file, kept.join("\n"));
  const after = readFileSync(file, "utf8");
  if (after.split("\n").some((l) => l.trim().split("=")[0]?.trim() === ORPHAN_KEY)) {
    process.stderr.write(`dispatch: FALHA no scrub: ${ORPHAN_KEY} persiste em ${file}\n`);
    process.exit(1);
  }
}

/**
 * Preflight de env (retro 2026-11-27): falha ANTES do bwrap quando
 * .sandcastle/.env tem (a) chave duplicada, (b) chave declarada sem
 * valor nem no arquivo nem no host, ou (c) {env:VAR} do provider do
 * modelo despachado (opencode.jsonc) sem declaração correspondente —
 * as três classes que queimaram dispatches reais. Provider de OUTROS
 * modelos não despachados vira apenas warning.
 */
function preflightEnv(cwd: string, model: string): void {
  const file = join(cwd, ".sandcastle", ".env");
  if (!existsSync(file)) return; // scrubEnv acabou de criar template — nada declarado
  const declared = new Map<string, string>();
  const dup = new Set<string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const key = t.slice(0, t.indexOf("=")).trim();
    const value = t.slice(t.indexOf("=") + 1).trim();
    if (declared.has(key)) dup.add(key);
    else declared.set(key, value);
  }
  const unresolved: string[] = [];
  for (const [key, value] of declared) {
    if (!value && !process.env[key]) unresolved.push(key);
  }
  const providerId = model.includes("/") ? model.split("/")[0] : "";
  const missingRequired: string[] = [];
  const warnOthers = new Set<string>();
  const cfg = join(cwd, "opencode.jsonc");
  if (providerId && existsSync(cfg)) {
    try {
      const raw = readFileSync(cfg, "utf8").replace(/^\s*\/\/.*$/gm, "");
      const providers = (JSON.parse(raw).provider ?? {}) as Record<string, unknown>;
      for (const [pid, pdef] of Object.entries(providers)) {
        const refs = JSON.stringify(pdef).match(/\{env:([A-Za-z0-9_]+)\}/g) ?? [];
        for (const ref of refs) {
          const key = ref.slice("{env:".length, -1);
          if (pid === providerId) {
            if (!declared.has(key) || (!declared.get(key) && !process.env[key])) missingRequired.push(key);
          } else {
            warnOthers.add(key);
          }
        }
      }
    } catch {
      process.stderr.write("dispatch: preflight: opencode.jsonc ilegível — validando só .sandcastle/.env\n");
    }
  }
  if (dup.size || unresolved.length || missingRequired.length) {
    process.stderr.write("dispatch: preflight FALHOU — não despachando (corrija .sandcastle/.env):\n");
    for (const k of dup) process.stderr.write(`  duplicada: ${k}\n`);
    for (const k of unresolved) process.stderr.write(`  sem valor (nem arquivo nem host): ${k}\n`);
    for (const k of missingRequired) process.stderr.write(`  {env:${k}} do provider ${providerId} não resolve\n`);
    process.exit(1);
  }
  if (warnOthers.size) {
    process.stderr.write(`dispatch: preflight: warning (outros providers): ${[...warnOthers].join(", ")}\n`);
  }
  process.stderr.write(`dispatch: preflight .sandcastle/.env OK (${declared.size} chave(s) resolvem)\n`);
}

async function main(): Promise<void> {
  const { spec, model, name, network } = parseArgs(process.argv.slice(2));
  // Ancora sempre na RAIZ do repo (não no subdir de invocação): o run()
  // ancora .sandcastle/worktrees e .env no cwd, e o prompt referencia o spec
  // a partir da raiz (cwd do agente = raiz do worktree).
  const rawCwd = process.cwd();
  if (!gitOk(rawCwd, "rev-parse", "--git-dir")) {
    process.stderr.write(`dispatch: erro: cwd não é repo git: ${rawCwd}\n`);
    process.exit(2);
  }
  const cwd = git(rawCwd, "rev-parse", "--show-toplevel");
  if (rawCwd !== cwd) {
    process.stderr.write(`dispatch: cwd ${rawCwd} não é raiz — ancorando na raiz ${cwd}\n`);
  }
  // Spec relativo é resolvido a partir do cwd de invocação e reexpresso
  // relativo à raiz (estável no prompt); absoluto fora do repo vai como está
  // (o agente pode não enxergá-lo — só o repo é montado no sandbox).
  const absSpec = isAbsolute(spec) ? spec : join(rawCwd, spec);
  const promptSpec = absSpec.startsWith(cwd + sep) ? relative(cwd, absSpec) : absSpec;

  const branch = `agent/${name}`;
  const baseHead = git(cwd, "rev-parse", "HEAD");
  const baseBranch = (() => {
    try {
      return git(cwd, "branch", "--show-current");
    } catch {
      return "";
    }
  })();
  process.stderr.write(
    `dispatch: repo=${cwd} base=${baseBranch || "(detached)"}@${baseHead.slice(0, 12)} branch=${branch}\n`,
  );

  // Rede: SÓ a flag --network controla (default on — decisão 'rede on +
  // endurecer DEV-ENV'). SANDCASTLE_BWRAP_NET não é lida pelo dispatch
  // (sem herança de ambiente); o patch a mantém como fallback p/ uso direto.
  if (process.env.SANDCASTLE_BWRAP_NET !== undefined) {
    process.stderr.write(
      "dispatch: nota: SANDCASTLE_BWRAP_NET está setada mas é ignorada — use --network on|off|isolated\n",
    );
  }
  if (network === "on") {
    process.stderr.write(
      "dispatch: rede do sandbox COMPARTILHADA (--share-net; exige DEV-ENV endurecido com auth)\n",
    );
  } else if (network === "isolated") {
    process.stderr.write("dispatch: rede ISOLADA (slirp4netns + --disable-host-loopback, SPIKE)\n");
  } else {
    process.stderr.write("dispatch: rede do sandbox DESLIGADA (--unshare-net, sem --share-net)\n");
  }

  scrubEnv(cwd);
  preflightEnv(cwd, model);

  // Instrução explícita de commit: o sandcastle não auto-commita — sem isso
  // a entrega típica vira branch vazia (commits[] vazio).
  const prompt =
    `leia o spec ${promptSpec} e o AGENTS.md do projeto e implemente. ` +
    `Commite o resultado na branch atual com git add e git commit (mensagem curta).`;
  process.stderr.write(`dispatch: prompt=${JSON.stringify(prompt)}\n`);

  // Mounts explícitos (vazio): a medição de dockerSockMounted deriva daqui,
  // não de literal — a regra "nunca montar docker.sock" é verificável.
  const mounts: { hostPath: string; sandboxPath?: string; readonly?: boolean }[] = [];

  let resultBranch = branch;
  let commits: { sha: string }[] = [];
  let error: { name: string; message: string } | undefined;

  // O run() do upstream escreve progresso em process.stdout mesmo em modo
  // file (printFileDisplayStartup usa console.log — sem modo silencioso).
  // Durante o run, espelhamos stdout→stderr (write + console) para que o
  // stdout final contenha SOMENTE o JSON da entrega.
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origConsoleLog = console.log.bind(console);
  const origConsoleInfo = console.info.bind(console);
  const mirrorWrite = (chunk: unknown): boolean => process.stderr.write(chunk as string);
  const mirrorLog = (...args: unknown[]): void => {
    process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`);
  };
  try {
    process.stdout.write = mirrorWrite as typeof process.stdout.write;
    console.log = mirrorLog as typeof console.log;
    console.info = mirrorLog as typeof console.info;
    try {
      const result = await run({
        agent: opencode(model, {
          agent: AGENT,
          // Workaround drift upstream (fase 2, blocker #2): o sandcastle 0.14.0
          // chama `opencode export <id>` / `opencode import` na captura de
          // sessão, mas esses subcomandos não existem no opencode >= 2.x
          // ("Unexpected positional argument") — a falha ocorria APÓS o
          // trabalho do agente, descartando result.commits. Desligar a
          // captura restaura o dispatch (sem resume/fork — dispatch é
          // one-shot; reativar quando o upstream suportar o CLI atual).
          captureSessions: false,
        }),
        // NUNCA merge-to-head automático: branch nomeada + merge manual humano.
        // NUNCA montar docker.sock: `mounts` acima é a lista completa.
        sandbox: bwrap({ network, mounts }),
        cwd,
        prompt,
        branchStrategy: { type: "branch", branch },
        name: `egm-dispatch/${name}`,
      });
      resultBranch = result.branch;
      commits = result.commits;
    } catch (e) {
      if (e instanceof StructuredOutputError) {
        resultBranch = e.branch || branch;
        commits = e.commits ?? [];
      }
      error = {
        name: e instanceof Error ? e.name : "UnknownError",
        message: e instanceof Error ? e.message : String(e),
      };
      process.stderr.write(`dispatch: run() falhou: ${error.name}: ${error.message.slice(0, 500)}\n`);
    }
  } finally {
    process.stdout.write = origStdoutWrite;
    console.log = origConsoleLog;
    console.info = origConsoleInfo;
  }

  const headAfter = git(cwd, "rev-parse", "HEAD");
  // `invariants` é o nome canônico (ex-`checks` colidia com o "split de
  // checks" da SKILL). `checks` segue como alias depreciado p/ compat.
  const invariants = {
    headUnchanged: headAfter === baseHead,
    headBefore: baseHead,
    headAfter,
    branchExists: gitOk(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`),
    dockerSockMounted: mounts.some((m) => m.hostPath === "/var/run/docker.sock"),
    network,
  };

  const out: Record<string, unknown> = {
    branch: resultBranch,
    commits,
    sandbox: "bwrap",
    invariants,
    checks: invariants,
  };
  if (error) {
    out.error = error;
    // Erro amigável (fase 2, pré-requisito do repo-alvo): o HOME do sandbox é
    // privado, então o opencode interno só enxerga agentes do projeto. Sem o
    // arquivo commitado, nada funciona — e arquivo não-commitado tampouco
    // adianta (a worktree do sandbox é checkout limpo do HEAD via
    // `git worktree add`, não cópia do working dir).
    if (/Agent not found/i.test(error.message)) {
      out.hint =
        `agente "${AGENT}" não resolvido pelo opencode interno. ` +
        `Commite .opencode/agents/${AGENT}.md no repo-alvo antes do dispatch ` +
        `(ver README "Pré-requisitos do repo-alvo").`;
      process.stderr.write(`dispatch: DICA: ${out.hint}\n`);
    }
  }
  process.stdout.write(`--- DISPATCH-JSON-BEGIN ---\n${JSON.stringify(out, null, 2)}\n`);
  process.exit(error ? 1 : 0);
}

await main();
