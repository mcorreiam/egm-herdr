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
- Rede: flag `--network on|off|isolated`, **default on** (decisão 'rede on +
  endurecer DEV-ENV', opção (a)). `SANDCASTLE_BWRAP_NET` é ignorada pelo
  dispatch (só vale p/ uso direto da API).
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
- `bwrap({ network: "isolated" })` → **SPIKE**: egresso à internet via
  slirp4netns (`--disable-host-loopback`) em outer bwrap helper, sem alcance
  aos serviços do host e sem sudo/root (ver "Modo isolated (SPIKE)").
- Fallback por ambiente: `SANDCASTLE_BWRAP_NET=on|off` (só quando a opção
  não é passada; **o dispatch sempre passa explícito — ignora a var**).
- `SANDCASTLE_SLIRP_BIN=<path>` (spike): override do binário slirp4netns
  (útil p/ teste fail-closed; produção deve usar o pacote do sistema).

## Env scrub

Só chaves **declaradas** em `<repo>/.sandcastle/.env` chegam ao sandbox
(semântica upstream `EnvResolver`: valor do arquivo ou do host; repo-root
`.env` fora da cadeia). O dispatch cria o arquivo (template mínimo, sem
segredos) se ausente e **remove qualquer linha `OPENCODE_SANDCASTL_API_KEY`**
(chave órfã — typo local, sem consumidor), abortando se persistir.

O **preflight** (retro 2026-11-27) falha *antes* do bwrap quando o `.sandcastle/.env`
tem: chave duplicada; chave declarada sem valor (nem no arquivo nem no host); ou
`{env:VAR}` do provider do modelo despachado (em `opencode.jsonc`) que não
resolve. Providers de outros modelos geram apenas warning. Credenciais são
preenchidas **só pelo humano** — o Elephant nunca escreve, blanca ou
placeholder em `.sandcastle/.env`.

## Credenciais de provider no sandbox (receita)

O `bwrap` roda com `HOME` privado: o sandbox **não vê** o
`~/.local/share/opencode/auth.json` do host. Para despachar com um provider
privado (opencode-go, OpenRouter, Xiaomi MiMo):

1. **Provider no `opencode.jsonc` do projeto-alvo** (commitado — o worktree
   nasce do `HEAD`, arquivo não-commitado não entra):

   ```jsonc
   {
     "provider": {
       "<provider-id>": {
         "npm": "@ai-sdk/openai-compatible",
         "name": "…",
         "options": { "baseURL": "<endpoint>/v1", "apiKey": "{env:NOME_DA_VAR}" },
         "models": { "<modelo>": { "name": "<modelo>" } }
       }
     }
   }
   ```

2. **Chave no `.sandcastle/.env`** (gitignored; preenchida pelo humano, extraída
   por one-liner que não exibe o valor). Nomes canônicos já validados ao vivo:

   | Provider | Endpoint | Var |
   |---|---|---|
   | OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | `OPENCODE_API_KEY` |
   | OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
   | Xiaomi MiMo token plan | `https://token-plan-sgp.xiaomimimo.com/v1` | `XIAOMI_MIMO_TOKEN_PLAN_KEY` |

3. **Gotcha de expiração**: chaves de API de console **expiram
   independentemente da sessão de sign-in** do host — o `auth.json` pode estar
   morto enquanto o TUI do host continua funcionando (sign-in ≠ API key).
   Antes de culpar o dispatch, valide a chave com uma chamada probe
   (~cents, sem exibir o valor); o preflight só checa presença, não validade.

## Regras de review

- **Nunca montar `/var/run/docker.sock`**: a lista `mounts` do dispatch é
  explícita e vazia; o campo `invariants.dockerSockMounted` deriva dela
  (não é literal).
- Agente real precisa **commitar** sozinho (o sandcastle não auto-commita;
  o prompt do dispatch já instrui commit desde o fix correspondente).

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
Fase (4) **isolated (SPIKE slirp4netns)**: egresso HTTPS + DNS funcionam;
8 alvos (127.0.0.1:5432/5433, IP LAN:5432, IP tailscale:5432, gateway
10.0.2.2:5432/6379/27017/9002) inalcançáveis com contagem anti-vacua
(controle `on` alcança — prova não-vacua); CapEff do inner = 0;
PoC `ip route del` dá EPERM (LAN + tailscale); martelo de 15 execs sem
furos; sem slirp o `bwrap()` erra explícito; `dispatch --network isolated`
de ponta a ponta (exit 0 + commits). Exige slirp4netns instalado
(ver "Modo isolated").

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
- **(c) Netns + filtragem de egress [PROTOTIPADA como modo isolated]**:
  namespace próprio com NAT usermode (slirp4netns) + `--disable-host-loopback`
  + rotas unreachable p/ os IPs do host. Isolamento com cloud funcional, sem
  privilégio — ver "Modo isolated (SPIKE)". Residual documentado lá
  (hairpin p/ IP público, race ~100ms, sem proxy-allowlist ainda).

## Modo isolated (SPIKE slirp4netns — opção (c) prototipada)

`--network isolated` (dispatch) / `bwrap({ network: "isolated" })`: o sandbox
ganha egresso à internet (o LLM funciona) sem alcançar os serviços do host.
Prova no smoke fase 4 (39/39): HTTPS 200 + DNS ok; 127.0.0.1:5432/5433,
IP-LAN:5432, IP-tailscale:5432 e gateway 10.0.2.2:5432/6379/27017/9002
inalcançáveis; CapEff do inner = 0; PoC `ip route del` dá EPERM;
martelo de 15 execs sem furos; sem slirp o dispatch erra explícito;
dispatch real de ponta a ponta (exit 0 + commits).

**Arquitetura** (prova por experimento — alternativas descartadas estão nos
Limites): o relay slirp PRECISA rodar no netns do host (lançado dentro do
sandbox, ele faria loop em si mesmo: pacotes saem pelo tap e voltam para o
próprio slirp, RX=0 no guest). Por isso cada exec isolated = outer bwrap
(helper, host-net, `--uid 0` + `CAP_SYS_ADMIN/NET_ADMIN`) que lança o inner
bwrap (sandbox real, CapEff=`0x0` via `--cap-drop ALL` — **o agente nunca
executa no outer**; medido ao vivo, antes do fix o inner herdava `0x201000`
e o bypass `ip route del` funcionava) + slirp4netns preso ao
netns do inner. O inner não cria userns próprio (usa o do outer). Nenhum
sudo/root. Pasta/passt foi preterida: espelha os IPs do host no guest
(pior p/ isolamento); slirp dá 10.0.2.0/24 privada + flag purpose-built
`--disable-host-loopback`.

**Dependências** (sem sudo — user-space, sem mutação do sistema): slirp4netns
1.2.1 + libslirp extraídos dos .debs do Ubuntu para `~/.local`
(`apt-get download`, sem root). Produção deve usar o pacote do sistema
(`/usr/bin/slirp4netns` tem precedência). Requer `/dev/net/tun` no host.

**Como o LAN-IP é bloqueado**: slirp NATeia guest→IP-LAN como "internet"
(hairpin). O launcher adiciona rota `unreachable` p/ cada IP global do host
(v4+v6, via `nsenter` + `ip`, caps em U — sem sudo) DENTRO do netns do guest,
fail-closed (exit 97/98/99 em vez de sandbox aberto). Kill graceful via
trap TERM (sem leak de slirp); `--exit-fd 4` cobre morte violenta do dispatch.

**Residuais honestos (não cobertos pelo spike)**: hairpin p/ IP **público**
do host (desconhecido sem serviço externo — DBs em 0.0.0.0 aceitariam);
janela de ~100ms entre subida do netns e instalação das rotas (agente real
gasta esse tempo em setup/DNS, mas não é airtight); sem proxy-allowlist
(egresso total, não só APIs de modelo); DNS depende do proxy slirp
(10.0.2.3); UDP assimétrico/multicast não avaliados; IPv6: `--enable-ipv6`
testado e REVERTIDO — guest só ganha link-local, sem rota global (nada
funcional); DNS AAAA resolve via transporte v4, mas não há egresso v6.

## Cinturão (firewall cgroup-scoped do modo isolated)

O ruleset nft (`/tmp/opencode/egm-cinturao.nft`, aplicado pelo usuário com
sudo — ver script de aplicação/rollback no mesmo diretório) casa **só** os
sockets do helper slirp: `socket cgroupv2 level 4
user.slice/user-1000.slice/user@1000.service/egmslirp.slice` (DROP p/
loopback/LAN/tailnet, ACCEPT só DNS 127.0.0.53:53; resto = policy accept,
então o workflow do host — psql, apps, healthchecks no mesmo UID — passa
intacto).

Para as regras casarem, o launcher do modo isolated se migra **a si mesmo**
para o holder `egm-slirp-holder.scope` (contrato com o ruleset — **NÃO
renomear**) ANTES de spawnar inner+slirp (filhos herdam o cgroup; sem janela
sem cobertura): garante o holder via `systemd-run --user
--slice=egmslirp.slice --unit=egm-slirp-holder.scope --scope` (self-heal;
ignora erro se já existir), escreve o próprio PID em `cgroup.procs`, e
aborta **fail-closed (exit 97)** se a verificação `grep egmslirp.slice
/proc/self/cgroup` falhar. O outer bwrap monta o bus D-Bus
(`/run/user/1000/bus`) e o cgroup pai (`user@1000.service`, sempre existe —
o bind direto da slice falharia em cold boot); DAC do host continua valendo
(só arquivos do próprio uid são graváveis). Prova no smoke:
`isolated/cinturao-cgroup`.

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
