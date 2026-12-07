# Prioridade das sessões

Um mod do Claude Code para quem trabalha com várias sessões do Claude ao mesmo tempo no mesmo computador. Você dá a cada sessão uma prioridade (Alta, Normal ou Baixa). Quando a máquina fica carregada, o mod pede às sessões menos importantes que parem num ponto seguro. Quando ela folga, devolve o trabalho a elas e deixa as sessões Alta abrirem mais agentes.

O mod só manda mensagens às sessões e interrompe turnos. Ele não mexe em arquivos do seu projeto, não faz push e não faz deploy.

## O que precisa

- **Windows.** O mod lê a CPU e a memória com o PowerShell.
- **O app de desktop do Claude** (aba Code). O mod usa as ferramentas de sessão do app para listar, avisar e parar as sessões.
- **Acesso a este repositório.** Ele é privado: você precisa ser convidado no GitHub, e o seu computador precisa ter uma credencial do git para o github.com (uma chave SSH, ou `gh auth login` e depois `gh auth setup-git`). A instalação não pede senha.

## Instalar

No prompt de uma sessão no terminal:

```
/plugin install prioridade-sessoes --marketplace MateusNotazz/prioridade-sessoes
```

Num shell:

```
claude plugin install prioridade-sessoes --marketplace MateusNotazz/prioridade-sessoes
```

No app de desktop, onde o `/plugin` não roda: clique no + ao lado da caixa de mensagem, depois em Plugins, em Add marketplace com `MateusNotazz/prioridade-sessoes` e em Add plugin.

## Ligar

Depois de instalado, o mod fica parado em todas as sessões. Ele não mede nada e não lê nada até você escolher a sessão que dirige.

1. Na sessão que abre as outras (a que as cria com "nova sessão"), digite `/prioridade aqui`.
2. Abra o painel com `/prioridade` e dê Alta às sessões que nunca devem parar e Baixa às que podem parar primeiro. Até você definir alguma prioridade, o mod só mede.

O mod cuida apenas das sessões abertas a partir da sessão que dirige. Para passar o controle a outra sessão, digite `/prioridade aqui` nela: a anterior para em até 30 s e manda "pode continuar" às que tinha pausado. Para desligar, use `/prioridade sair`.

Outros comandos:

- `/prioridade <nome da sessão> alta|normal|baixa` define a prioridade.
- `/prioridade auto` liga ou desliga a parte automática. Desligada, o mod só mede e retoma as sessões pausadas.
- `/prioridade retomar` manda "pode continuar" a todas as pausadas agora.

Você também pode pedir ao Claude, na conversa da sessão que dirige, para mudar uma prioridade. Ele usa a ferramenta `prioridade` do mod, e só quando você pedir.

## Como o mod decide

O mod lê a máquina a cada 30 s.

- **Pausa:** com a CPU em 85% ou mais, ou a memória livre abaixo de 15%, por 2 min, o mod pede a uma sessão que está trabalhando e não é Alta (Baixa primeiro, depois Normal) que pare num ponto seguro. Se ela seguir trabalhando 3 min depois, o mod interrompe o turno. Mais uma sessão pode ser pausada a cada 2 min.
- **Retomada:** com a CPU abaixo de 60% e a memória livre acima de 30% por 5 min, o mod manda "pode continuar", uma sessão por vez, Normal antes de Baixa e a mais antiga primeiro.
- **Folga:** com a CPU abaixo de 50% e a memória livre acima de 30% por 3 min, e ninguém pausado, as sessões Alta que estão trabalhando podem abrir até 2 agentes a mais, no máximo uma vez a cada 45 min.
- **Se você retomar uma sessão pausada** por conta própria, o mod a deixa fora da pausa por 30 min.

### Trava opcional

Enquanto existir o arquivo `.git/prioridade.lock` no repositório da sessão que dirige, o mod só pede para parar e nunca interrompe. Use isso durante algo que não pode ficar pela metade, como um deploy ou uma migração:

```powershell
New-Item .git\prioridade.lock -ItemType File
```

Apague o arquivo quando terminar. Fora de um repositório git não há trava, e o mod pode interromper normalmente.

## O app de desktop (opcional)

`app/index.html` é um app com duas abas:

- **Prioridades:** o estado da máquina, o gráfico dos últimos 30 minutos e as sessões por prioridade.
- **Rede ao vivo:** um gráfico animado do que cada sessão está fazendo.

O mod e o app conversam por arquivos em `~/.claude/prioridade-sessoes-app/`, que ficam só no seu computador. Para usar o app:

1. Peça ao Claude, no app de desktop: "publique o arquivo app/index.html como um artefato com a capacidade desktop".
2. Abra o artefato e instale-o pelo menu do artefato. Ele pede acesso ao computador para ler esses arquivos e as conversas das sessões. Na Rede ao vivo ele mostra só os nomes das ferramentas, nunca o conteúdo.

O painel do próprio mod (`/prioridade`) mostra o mesmo, sem o app.

O acesso total ao computador pode ser recusado, e aí o app não funciona: ele precisa desse acesso para ler `~/.claude/prioridade-sessoes-app/`. O Claude recusa quando a sua organização não permite acesso total aos apps de artefato ou quando não consegue confirmar que o artefato só foi escrito por gente da organização. Nesse caso o botão "Conectar ao mod" mostra o estado das permissões em vez de pedir o acesso. Use o painel do mod (`/prioridade`), que funciona sem o app.
