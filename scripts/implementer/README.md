# egm-implementer dispatch (fase 2 — sandcastle)

Dispatch do agente `egm-implementer` em sandbox isolado (sandcastle `bwrap`,
rede desligada). Pacote próprio em `scripts/implementer/` (bun).

## Uso

```sh
cd <repo-alvo>   # pode ser subdir: o dispatch ancora na raiz (git toplevel)
bun /home/marco/projects/egm-herdr/scripts/implementer/dispatch.ts \
  --spec <path> --model <model> --name <agent-name> [--network on|off]
```

- Branch: sempre `agent/<name>` (`type: "branch"`). **Nunca** merge-to-head
  automático — o merge é manual e humano (`result.commits` no JSON).
- Prompt: `leia o spec <path> e o AGENTS.md do projeto e implemente` +
  instrução explícita de commit (o sandcastle não auto-commita).
- Rede: flag `--network on|off`, **default on** (decisão 'rede on + endurecer
  DEV-ENV', opção (a)). `SANDCASTLE_BWRAP_NET` é ignorada pelo dispatch.
- Saída: sentinela `--- DISPATCH-JSON-BEGIN ---` + JSON em stdout:
  `{ branch, commits: [{sha}], sandbox: "bwrap", invariants, checks }`
  (`checks` = alias depreciado de `invariants`; em falha soma `error` e
  exit != 0; o progresso do upstream vai p/ stderr).
- Pré-requisitos do repo-alvo: ver seção abaixo (sem eles, falha rápida
  com `hint` no JSON).

## Pré-requisitos do repo-alvo (leia antes do primeiro dispatch)

O `opencode` interno roda com HOME privado — **só enxerga configuração do
projeto**. O dispatch falha rápido (exit != 0, JSON com `error` + `hint`)
se faltar:

1. **Agente commitado**: `.opencode/agents/egm-implementer.md` deve existir
   **commitado** no repo-alvo. Arquivo não-commitado NÃO adianta: a worktree
   do sandbox é checkout limpo do HEAD (`git worktree add`), não cópia do
   working dir. Decisão consciente: sem auto-instalação — o perfil do agente
   carrega o deny floor de segurança e merece review humano antes de entrar
   num repo; e instalar sem commitar seria invisível ao sandbox (ou exigiria
   commit automático do dispatch no seu histórico — invasivo demais).
2. **Modelo resolvível**: provider em `opencode.jsonc` do projeto + chaves
   declaradas em `.sandcastle/.env` (ex.: `XIAOMI_MIMO_TOKEN_PLAN_KEY=` vazio
   resolve do host).
3. **Commit é dever do agente**: o sandcastle não auto-commita — o spec (ou o
   perfil) precisa instruir o commit, senão o trabalho fica uncommitted na
   worktree preservada.

## Rede (patch local + decisão (a) ESCOLHIDA)

Decisão do usuário: **opção (a) — rede on + endurecer DEV-ENV**.
O `dispatch.ts` roda com `--network on` por default; endurecer os serviços
locais com auth (bind `127.0.0.1`, credenciais fora do sandbox) é trabalho
em andamento — sem isso, `(a)` é dissuasão, não isolamento.

O provider `bwrap` do upstream passa `--share-net` incondicionalmente
(`src/bwrapSandbox.ts:234-235`). O patch (`patches/`, aplicado via
`patchedDependencies` do bun no `bun install`) adiciona o knob `network`
com **default `off`** (defesa em profundidade p/ uso direto da API):

- `bwrap({ network: "off" })` → sem `--share-net` (só `--unshare-all`):
  o sandbox não alcança localhost nem a LAN.
- `bwrap({ network: "on" })` → comportamento upstream.
- Fallback por ambiente: `SANDCASTLE_BWRAP_NET=on|off` (só quando a opção
  não é passada; **o dispatch sempre passa explícito — ignora a var**).

## Env scrub

Só chaves **declaradas** em `<repo>/.sandcastle/.env` chegam ao sandbox
(semântica upstream `EnvResolver`: valor do arquivo ou do host; repo-root
`.env` fora da cadeia). O dispatch cria o arquivo (template mínimo, sem
segredos) se ausente e **remove qualquer linha `OPENCODE_SANDCASTL_API_KEY`**
(chave órfã — typo local, sem consumidor), abortando se persistir.

## Regras de review

- **Nunca montar `/var/run/docker.sock`**: nenhum `mounts` é passado ao
  `bwrap()` (invariante estática; `checks.dockerSockMounted: false`).
- Agente real precisa **commitar** sozinho (o sandcastle não auto-commita e
  o prompt do dispatch não instrui commit — ver "Limites").

## Smoke

```sh
bun scripts/implementer/smoke.ts   # usa /tmp/opencode/sandcastle-it (recriado)
```

Fases: (1) localhost inalcançável com `network:"off"` (controle `"on"`
alcança); (2) `run()` com provider stub commita `hello.txt` em `agent/*`
sem mover o HEAD do main, `commits[]` auditável; (3) **GATE DURO**:
setup autocontido do alvo + `dispatch.ts` real com default de rede —
exit 0, `error` ausente, `commits.length >= 1` com sha no log da branch são
obrigatórios (anti-falso-verde: a fase 3 antiga passava com exit=1).
A fase 3 exige credencial do host (`XIAOMI_MIMO_TOKEN_PLAN_KEY`), rede e
tokens — sem isso o gate falha explicitamente (não verde).

## Paradoxo rede-off × LLM cloud (opção (a) ESCOLHIDA)

Com rede desligada o sandbox não alcança nenhuma API de modelo; com rede
compartilhada ele alcança os DBs locais. **Decisão do usuário: opção (a)** —
rede on + endurecer DEV-ENV (trabalho em andamento). Registro das avaliadas:

- **(a) Rede on + serviços locais endurecidos com auth [ESCOLHIDA]**:
  aceitar `--share-net` e tratar cada DB/serviço como exposto — auth forte,
  bind em `127.0.0.1` (nunca `0.0.0.0`), credenciais fora do sandbox.
  Menor atrito, proteção mais fraca (dissuasão, não isolamento).
- **(b) Default off + override por tarefa, com consentimento**: isolamento
  como regra, egresso como exceção explícita. Preterida.
- **(c) Netns + filtragem de egress**: namespace próprio com proxy de saída
  allowlist (só endpoints das APIs de modelo). Isolamento real com cloud
  funcional — mas exige privilégio (root/slirp); fora do bwrap
  não-privilegiado puro. Futura.

## Limites conhecidos (blockers registrados)

1. **Rede off ⟂ LLM cloud**: ver seção "Paradoxo rede-off × LLM cloud".
2. **`SessionCaptureError` (drift upstream × opencode v2.3.2) — workaround
   APLICADO**: o provider `opencode()` do sandcastle 0.14.0 chama
   `opencode export <id>` / `opencode import`, subcomandos inexistentes no
   `opencode` atual (`Unexpected positional argument`). Falhava pós-trabalho
   do agente, descartando `result.commits`. O dispatch passa
   `captureSessions: false` (one-shot, sem resume/fork); reativar quando o
   upstream suportar o CLI atual.
3. **Commit é dever do agente**: verificado ao vivo — sem instrução de
   commit (no spec ou no perfil), o agente escreve mas não commita.
4. **Bwrap monta PATHs do host fora do HOME** (ex.: `~/.opencode/bin`,
   `~/.nvm`) como toolchain read-only — comportamento upstream, não do patch.
