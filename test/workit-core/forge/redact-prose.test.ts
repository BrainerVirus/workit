import { describe, expect, spyOn, test } from "bun:test";
import { redactProse, redactText } from "@/packages/workit-core/src/forge/redact";

const lines = (text: string): string[] => text.trim().split("\n");

/** Questions, errors and tasks without a secret, in three languages. */
const PLAIN = lines(`
Which password rule do you want?
Which token to use?
¿Qué contraseña quieres para el demo?
Qual senha devo usar?
The pin is wrong
Is the token right?
The token is missing
The API key is expired
The password is not set
Which key should win when both exist?
Should the token live in the keychain or in a file?
Do you want a password prompt or a browser login?
How long should the token stay valid?
Should I rename the key column?
Does the password field need a hint?
Can the pin have letters?
Which token scopes does the bot need?
Should we drop password login next month?
What happens when the token runs out?
Where should the API key come from?
Who may rotate the access key?
Is a password required for guests?
Should the key be unique per team?
Which password manager does your team have?
Do we ask for the pin again after a restart?
Should the secret be shared between both services?
Is the license key checked offline?
Do you prefer key based login?
Should wrong pin attempts lock the account?
Which key opens the menu?
What password length do you want?
Is the token budget per session or per day?
Should the token counter show thousands?
Keep the token cache or remove it?
Use token authentication or cookies?
Should I use the password screen from the old app?
Should we use bearer authentication for the API?
Is the token bearer or basic?
Does the token need admin rights?
May I delete the unused access keys?
Should the password expire?
Do you want one key per repository?
Is the password hint shown to everybody?
Can users paste the token twice?
Should I set the token limit higher?
Which pin did you mean, the map one or the door one?
Should login and password errors look the same?
What should the empty key mean?
Do you want the primary key to change?
Should the password policy apply to old accounts?
Error: token expired
The access token is invalid
The API key was rejected by the server
Password too short
The password is too weak
The token has no write scope
The key was not found
The pin is blocked after three attempts
The private key is unreadable
The secret is empty
The license key is no longer valid
The token was revoked yesterday
The password does not match
The passwords are different
The token could not be refreshed
The key already exists
The API key is unknown to the provider
Login failed: the password is incorrect
The token is still valid
The OTP is late
The password is stored as a hash
The key is null in this case
The token is read from the environment
The secret is mounted twice
The pin is optional here
The access key is inactive
The token was created without an owner
The password reset mail never arrived
The key is longer than the column
The token is only sent over TLS
No API key configured
A token is needed for this step
The key is duplicated in the map
The token refresh fails after an hour
The password is visible in the form
Add a password strength meter
Fix token refresh on slow networks
Move the key handler into its own file
Write a test for the expired token case
Rename token to session
Remove the password column from the export
Show the pin dialog before the payment
Change the password page title
Change the token to expire after an hour
Reset the password on the staging server
Pin React to the current version
Pin the version of the linter
Pin 19.2.0 until the fix is out
Document how the API key gets rotated
Make the token count visible
Sort by key instead of name
Cache the token between runs
Ask for the password only once
Translate the password error messages
Log in with the password form
Replace the secret store with the keychain
Validate the key before saving
Hide the token behind a button
Update the token docs
Use the key from the config
Set the password rules in the admin page
Split the token parser into two parts
Mask the API key in the logs
Try the token again after a minute
Limit the pin to 6 digits
Set the token lifetime to 30 days
The password **must** be changed at first login
The token (from the vault) works
¿Qué clave usamos para ordenar?
¿El token es correcto?
¿Qué token debo usar?
¿La contraseña debe tener símbolos?
¿Quieres una contraseña por usuario o por equipo?
¿Dónde guardo el token del bot?
¿Cambiamos la contraseña del servidor de pruebas?
¿Cuánto dura el token antes de vencer?
¿El pin puede empezar con cero?
¿La clave primaria cambia de nombre?
¿Pedimos la contraseña otra vez al borrar?
¿Uso la contraseña nueva o la anterior?
La contraseña es incorrecta
La contraseña está vencida
El token es inválido
El token venció ayer
La clave es obligatoria
La clave no existe en la tabla
El pin es demasiado corto
El token no tiene permisos
La contraseña es muy débil
La contraseña nueva no coincide
La clave es única por cliente
Agrega una validación de contraseña al formulario
Cambia la contraseña vieja del entorno de pruebas
Mueve el token al archivo de configuración
Muestra el pin solo una vez
Usa el token guardado en la sesión
Borra las contraseñas antiguas de la tabla
Con la clave correcta funciona
Qual token está em uso?
A senha é obrigatória?
A senha é muito curta
O token é inválido
A senha está errada
O token expirou ontem
A senha precisa ter símbolos?
Quer uma senha por usuário ou por equipe?
Onde guardo o token do robô?
Mudamos a senha do servidor de testes?
O pin pode começar com zero?
A senha é diferente em produção
O token é renovado a cada hora
A senha antiga ainda funciona
Adicione a tela de senha ao aplicativo
Use o token salvo na sessão
Mostre a senha apenas uma vez
Troque a senha padrão do ambiente
Com a senha correta funciona
Remova a coluna de senha da exportação
O pin é opcional nesta tela
Posso apagar os tokens antigos?
Which password should the demo account have?
Is it fine if the token stays in memory?
What is the token for?
Do we show the key or the label?
Should the pin be four or six digits?
Who owns the signing key?
Is this password still in use?
Should every worker get its own token?
Do you want to keep the old password screen?
Which of the two keys is the primary one?
Should a wrong password show an error or a warning?
Should I put the token in the header or in the query?
Can I reuse the access key from last week?
Do guests need a pin too?
Should we store the password encrypted or hashed?
Is a token per device enough?
How many tokens does one run cost?
Which key combination closes the panel?
Would a passphrase be better than a password?
Does the API key belong to the team?
Should the token page list revoked tokens as well?
Why does the password dialog open twice?
Shall I pin Node to the version of the server?
Should the secret scanner run on every commit?
Do you want password rules like in the old app?
Is the OTP step needed on trusted devices?
With which token does the pipeline log in?
Should I use the token helper from core?
Should I use the key as the title?
Can we use API keys instead of OAuth?
Do we use token streaming here?
Should we use password less login?
Shall we use pin entry on tablets?
Do you want to use the password generator?
What if the token is stolen?
What if the password is forgotten?
Is it a problem that the key is so long?
The token is longer than 255 characters
The password is eight characters long
The key is part of the address
The token is generated by the server
The key is case-sensitive
The secret is out of date
The pin is too easy to guess
The token is not a JWT
The password is asked again after each reload
The key is sorted before the hash
The token is about to expire
The API key is limited to one project
The token is per user
The password is never logged
The key is where the crash starts
The access key is read-only
The token is written to the log
The password is unchanged
The private key is encrypted
The token is what the server checks
The key is only a number
The password was changed by the admin
The tokens are counted twice
The passwords are hashed with a salt
The token is already in the store
The key is the name of the branch
The pin is hidden behind dots
The license key is bound to one machine
The token is worthless after logout
The key was renamed in the last release
Wrong token type in the request
Could not decrypt the private key
Unexpected token in JSON
Unexpected token else in line 40
No password given
The server wants a token with write rights
Password must contain a digit
Password and user are swapped in the form
Token count is off by one
Key handler ignores repeated keys
Pin dialog does not close
Password reset link opens the wrong page
Remove the token when the user logs out
Set the key to null when it is empty
Set the password to something longer
Change the token to a shorter one
Reset the pin counter at midnight
Update the password to match the new policy
Rotate the API key every month
Enter the password below
Type the pin twice to confirm
Paste the token here
Use the same key for both maps
Use a password longer than twelve characters
Replace the key icon
Test with an expired token
Test the login with a wrong password
Log in with the token from the vault
Show the password requirements under the field
Add a copy button next to the API key
Make the key bold in the table
Sign the build with the release key
Try the key first and the password later
Keep the pin out of the logs
Use the token introspection endpoint
Read the API key once at start
Pin GitHub Actions to a commit
Pin react@19.1.0 in the lockfile
Pin the header while scrolling
Drop the secret from the example
The login and password fields overlap
Does login need a password at all?
¿Cuál es la clave primaria de esta tabla?
¿Qué pin prefieres, de cuatro o de seis?
¿Mostramos la contraseña mientras se escribe?
¿Borro el token al cerrar sesión?
¿La clave debe ser única?
¿Hace falta una contraseña para los invitados?
¿Quién puede ver el token?
¿El token caduca o dura para siempre?
¿Usamos la contraseña actual para confirmar?
¿Con qué token entra el robot?
¿Pongo la clave en la cabecera?
¿La contraseña temporal vence en un día?
La contraseña es demasiado larga
La contraseña fue cambiada ayer
La clave es muy larga para la columna
El token es de otro proyecto
El token no es válido
El pin es necesario para pagar
La clave es el nombre del cliente
La contraseña es la misma en ambos entornos
El token es generado por el servidor
La contraseña no puede estar vacía
El token caducado sigue en la lista
Falta la contraseña en el archivo de ejemplo
Error al leer la clave privada
Usa la clave primaria para ordenar
Usa el token del entorno de pruebas
Usa una contraseña distinta por entorno
Entra con la contraseña de siempre
Cambia el token a uno de solo lectura
Quita el pin de la pantalla de pago
Guarda el token cifrado en la base
Pon la contraseña debajo del usuario
Revisa la clave antes de guardar
Renueva el token cada hora
Escribe la contraseña dos veces
¿Pedimos el pin al abrir la app?
Qual é o tamanho mínimo da senha?
Qual chave ganha quando há duas?
Onde fica o token do teste?
A senha deve expirar?
O token vale por quanto tempo?
Posso remover a senha do exemplo?
Usamos token ou cookie?
Mostramos a senha durante a digitação?
O pin precisa de seis dígitos?
Com qual token o robô entra?
A senha é a mesma nos dois ambientes
A senha é fraca demais
A senha foi trocada ontem
O token é de outro projeto
O token é gerado pelo servidor
O token não é válido
O pin é pedido duas vezes
A senha é necessária para pagar
O token vencido continua na lista
Falta a senha no arquivo de exemplo
Erro ao ler o token do ambiente
Use a senha do ambiente de testes
Use o token mais recente
Mude a senha a cada mês
Digite a senha novamente
Entre com a senha de sempre
Tire o pin da tela de pagamento
Guarde o token cifrado no banco
Mostre um aviso quando a senha expirar
Troque o token antes de vencer
Which password should I put in the example file?
Should the password screen come before the welcome page?
Should I use the password from the vault or ask you each time?
Do you want me to rotate the token today?
Which token has access to the packages?
Is it okay to log the key name?
Should the pin code be hidden while typing?
Is the password allowed to contain spaces?
Should I set a password for the test database?
Which of these keys can go?
Do we want a token limit for each worker?
Should I change the password rules or leave them?
Does the client send the token in a cookie?
Should the secret be created by hand?
Do you want to enter the password once per day?
Can we use a pin on the phone and a password on the web?
The password was not accepted
The password is missing in the request
The password is only checked on the server
The password is expired since Monday
The password is needed to unlock the vault
The password is managed by the platform team
The pin is required for refunds
The pin is not set for this user
The pin is not the problem
The pin is stored in the wrong table
The secret is not mounted in the job
The secret is managed outside the repository
The token is wrong
The token is rejected with a 401
The token is from another account
The key is already in use
The key is not sorted
The API key is missing in the environment
The access key is not needed any more
The private key is protected by a passphrase
The passphrase is wrong
Password check fails for empty input
Token validation takes too long
No token found in the keychain
Cannot read the key file
Wrong password, two attempts left
Add a pin field to the user form
Add password rules to the sign-up page
Write the token to the keychain
Change the password in the vault, then deploy
Reset the password after three failures
Set the password on first start
Set the token as an environment variable
Use the password that the vault returns
Use the same password in both tests
Use the pin that the user chose
Use the token of the bot
Enter the pin and press OK
Enter the password, then continue
Log in with your password and the code
Ask for the pin when the amount is high
Test the form with a long password
Delete the token when the test ends
Pin the action to a commit
Pin the image version
Pin the package manager
Key order must be stable
Tokens are cheap compared to time
¿Qué contraseña pongo en el ejemplo?
¿Roto el token hoy?
¿Qué token tiene acceso a los paquetes?
¿El pin queda oculto al escribir?
¿Pongo una contraseña a la base de pruebas?
¿Cambio las reglas de contraseña o las dejo?
¿La clave se guarda en el servidor?
La contraseña no fue aceptada
La contraseña es necesaria para abrir la bóveda
La contraseña es administrada por otro equipo
La contraseña es demasiado simple
El pin no está configurado
El pin es incorrecto
El token es rechazado con un 401
El token no está en el llavero
La clave ya está en uso
La clave es larga
La clave privada está protegida
Agrega un campo de pin al formulario
Cambia la contraseña en la bóveda y despliega
Usa la contraseña que devuelve la bóveda
Usa la misma contraseña en ambas pruebas
Usa el token del bot
Ingresa el pin y presiona aceptar
Entra con tu contraseña y el código
Borra el token cuando termine la prueba
Que senha coloco no exemplo?
Troco o token hoje?
Que token tem acesso aos pacotes?
O pin fica oculto ao digitar?
Mudo as regras de senha ou deixo assim?
A senha não foi aceita
A senha é necessária para abrir o cofre
A senha é administrada por outra equipe
A senha é simples demais
O pin não está configurado
O pin é incorreto
O token é recusado com um 401
O token não está no cofre
A senha está protegida
Adicione um campo de pin ao formulário
Mude a senha no cofre e publique
Use a senha que o cofre devolve
Use a mesma senha nos dois testes
Use o token do robô
Digite o pin e aperte continuar
Entre com sua senha e o código
Apague o token quando o teste terminar
`);

/** A text and, after ` => `, what of it must not show. */
const SECRET = lines(`
my pin is gatito => gatito
password is hunter2 => hunter2
the password: sunshine => sunshine
use password sunshine => sunshine
the password is trinity => trinity
the password is Sunshine today => Sunshine
the password is now sunshine => sunshine
the password was dragon until May => dragon
my password is monkey, log in => monkey
the wifi password is butterfly => butterfly
the token is xkqjzvbw => xkqjzvbw
the passcode is tiger => tiger
the passphrase is velvet => velvet
the otp is falcon => falcon
the secret is pumpkin => pumpkin
pw is panther => panther
pwd is panther => panther
if the password is dragon, change it => dragon
I think the password is dragon => dragon
the root password is dragon on both => dragon
the pin is 4821 => 4821
the pin is 482 => 482
the pin 482193 works => 482193
is the pin 4821? => 4821
is the password hunter2 right? => hunter2
is the token ab12cd34 valid? => ab12cd34
which password works, Hunter2 or none? the password Hunter2x => Hunter2x
why does the password dr4gon fail? => dr4gon
the password drAgon fails => drAgon
the password dragon_fire fails => dragon_fire
the password dragon!fire fails => dragon!fire
the password dragon#fire fails => dragon#fire
the password dragon@home fails => dragon@home
the password dragon$fire fails => dragon$fire
the key a8f3e9b2c1 fails => a8f3e9b2c1
the key qwrtpsdfg fails => qwrtpsdfg
the token qwertyuiop fails => qwertyuiop
the token abcdefghijklmnopqrstuvw fails => abcdefghijklmnopqrstuvw
the token AbCdEfGh fails => AbCdEfGh
the token ABCDEFGH fails => ABCDEFGH
the token "sunshine" fails => sunshine
the password 'sunshine' fails => sunshine
the password \`sunshine\` fails => sunshine
the key "zebra" is the one => zebra
use the password dragon => dragon
use my password dragon please => dragon
log in with password dragon => dragon
log in with the password dragon => dragon
log in with the lab password dragon => dragon
sign in with my pin gatito => gatito
enter the pin gatito => gatito
enter password dragon at the prompt => dragon
type the password dragon => dragon
type my pin zebra => zebra
try the password dragon => dragon
try password dragon first => dragon
set password dragon => dragon
use token abcdef here => abcdef
Should I use token abcdef? => abcdef
change the password to dragon => dragon
change the password to dragon today => dragon
reset the pin to gatito => gatito
set the lab password to dragon => dragon
I changed the password to dragon => dragon
switch the passphrase to velvet => velvet
password=dragon => dragon
password = dragon => dragon
password:dragon => dragon
password is: dragon fire => fire
the password: correct horse battery => battery
token: zebra => zebra
token=zebra => zebra
Token: zebra in prod => zebra
api_key: lantern => lantern
api key: lantern => lantern
API_KEY=lantern => lantern
DB_PASSWORD=sunshine => sunshine
DB_PASSWORD: sunshine => sunshine
export GH_TOKEN=zebra => zebra
client_secret: pumpkin => pumpkin
secret = pumpkin => pumpkin
"password": "sunshine" => sunshine
{"token":"zebra"} => zebra
Authorization: Bearer zebra => zebra
Authorization: Basic zebra => zebra
Bearer abcdefghijklmnop => abcdefghijklmnop
X-Api-Key: lantern => lantern
Cookie: session=zebra => zebra
Set-Cookie: zebra => zebra
--password dragon => dragon
--token=zebra => zebra
--api-key lantern => lantern
--client-secret "a pumpkin" => pumpkin
sshpass -p dragon ssh host => dragon
mysql -u root -pdragon db => dragon
curl -u ana:dragon https://x.test => dragon
machine x.test login ana password dragon => dragon
login ana password dragon => dragon
https://ana:dragon@x.test/a => dragon
https://x.test/cb?code=zx81zx => zx81zx
https://x.test/cb?token=zebra => zebra
https://x.test/reset?key=lantern => lantern
the password for the lab is ana/dragon => dragon
the password ana/dragon works => dragon
the password is ana/dragon => dragon
log in with admin / Dragon7! there => Dragon7
write to ana.b@mail.example.com => ana.b
wifi pass: dragon => dragon
pw: dragon => dragon
passcode: tiger => tiger
passphrase: zebra lamp river => river
the pin: gatito => gatito
otp: falcon => falcon
la contraseña es gatito => gatito
la contraseña es: gatito azul => azul
la contraseña es ahora gatito => gatito
la contraseña era gatito => gatito
mi pin es gatito => gatito
la clave es ventana => ventana
la clave es ventana en producción => ventana
usa la contraseña gatito => gatito
usa la clave ventana => ventana
entra con la contraseña gatito => gatito
entra con la clave ventana => ventana
ingresa el pin gatito => gatito
escribe la contraseña gatito => gatito
prueba la clave ventana => ventana
cambia la contraseña a gatito => gatito
cambié la clave a ventana => ventana
contraseña: gatito => gatito
contraseña=gatito => gatito
clave: ventana => ventana
la contraseña g4tito falla => g4tito
la clave Ventana9 falla => Ventana9
la contraseña de prueba es ana/cebra => cebra
a senha é gatinho => gatinho
a senha é gatinho em produção => gatinho
a senha é agora gatinho => gatinho
a senha era gatinho => gatinho
minha senha é janela => janela
meu pin é janela => janela
use a senha gatinho => gatinho
entre com a senha gatinho => gatinho
digite a senha gatinho => gatinho
digite o pin janela => janela
mude a senha a gatinho => gatinho
senha: gatinho => gatinho
senha = gatinho => gatinho
senha=gatinho => gatinho
a senha g4tinho falha => g4tinho
a senha Janela9 falha => Janela9
o token ab12cd34 falha => ab12cd34
the password is ana/secret => ana/
the password is spring => spring
la clave es helado => helado
the password is elefante => elefante
the password is alfred => alfred
mysql password is morning => morning
ssh ana@10.0.0.12 first => ana@
`).map((line) => line.split(" => ") as [string, string]);

/** Masked until now. No form tells them from "the password rule applies". */
const SHOWN = lines(`
cambia la contraseña zebra ya
el token es cebra
is the password hunter?
o token é zebra
paste the token zebra
set the token to zebra
the access key is lantern
the api key is banana
the api key is zebra
the key is zebra
the license key is marble
the password hunter works
the private key is walrus
the token is zebra
update the api key to lantern
usa el token cebra
using key lantern
with api key lantern it works
`);

describe("redactProse on whole sentences", () => {
  test("Given sentences without a secret, Then all stay as they are", () => {
    expect(PLAIN.length).toBeGreaterThan(150);
    expect(PLAIN.map(redactProse)).toEqual(PLAIN);
  });

  test("Given sentences with a secret, Then none shows it", () => {
    expect(SECRET.length).toBeGreaterThan(150);
    expect(SECRET.filter(([text, secret]) => redactProse(text).includes(secret))).toEqual([]);
  });

  test("Given a plain word that nothing hands over, or one behind a token or a key, Then it shows", () => {
    expect(SHOWN.map(redactProse)).toEqual(SHOWN);
  });

  test("Given a password beside a login, in either order, Then it does not show", () => {
    for (const [text, secret] of [
      ["user postgres, password postgres", "password postgres"],
      ["user admin and password banana", "banana"],
      ["usuario ana, contraseña platano", "platano"],
      ["usuário ana e senha banana", "banana"],
      ["username: ana, password banana", "banana"],
      ["login ana / password banana", "banana"],
      ["the user is ana and the password banana", "banana"],
      ["admin, password banana", "banana"],
      ["ana@mail.example.com, password banana", "banana"],
      ["10.0.0.5, password banana", "banana"],
      ["https://x.test, password banana", "banana"],
      ["account ana, pin gatito", "gatito"],
      ["user ana pass banana", "banana"],
      ["sign in as ana, password banana", "banana"],
      ["entra como ana, contraseña platano", "platano"],
      ["entre como ana, senha banana", "banana"],
      ["admin account, password banana", "banana"],
      ["credentials are ana and password banana", "banana"],
      ["the account ana has password banana", "banana"],
      ["la cuenta ana tiene contraseña platano", "platano"],
      ["password banana, user admin", "banana"],
      ["password banana for user ana", "banana"],
      ["contraseña platano, usuario ana", "platano"],
      ["senha banana (usuário ana)", "banana"],
    ])
      expect(redactProse(text), text).not.toContain(secret);
  });

  test("Given a login and a password that are only spoken of, Then the sentence stays", () => {
    for (const text of [
      "The user and password fields overlap",
      "The login and the password screen look alike",
      "When the user forgets the password, show the link",
      "Ask the user for the password again",
      "The user entered the password twice",
      "Move the user name and password label to the left",
      "The account and password pages are slow",
      "The admin account, password rules and tokens are listed",
      "Sign in as before, password first",
      "Sign in as admin, password reset works",
      "The account page has password fields",
      "Credentials are checked and password errors are shown",
      "Entra como siempre, contraseña incluida",
      "The user tests pass on Linux",
      "The pin is reset to zero",
      "key: value pairs",
      "Usuario y contraseña incorrectos",
    ])
      expect(redactProse(text)).toBe(text);
  });

  test("Given the token forms of Shopify and Google OAuth, Then both masks hide them", () => {
    for (const token of [
      ...["at", "ca", "pa", "ss"].map((kind) => `shp${kind}_${"0a".repeat(16)}`),
      `ya29.${"aB3_".repeat(8)}`,
      `GOCSPX-${"aB3_".repeat(7)}`,
    ])
      expect([redactText(`got ${token} back`), redactProse(`got ${token} back`)]).toEqual([
        "got [REDACTED] back",
        "got [REDACTED] back",
      ]);
  });

  // No clock: how many characters the mask's own searches and cuts look at.
  test("Given hostile text of twice the length, Then the work is twice as much", () => {
    const work = (text: string): number => {
      let steps = 0;
      const { exec, test: matches } = RegExp.prototype;
      const cut = String.prototype.slice;
      const spies = [
        spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, on: string) {
          // `replace` asks a spied exec with the whole text for each match: that is the spy's own work.
          if (!this.global) steps += on.length;
          return exec.call(this, on);
        }),
        spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, on: string) {
          steps += on.length;
          return matches.call(this, on);
        }),
        spyOn(String.prototype, "slice").mockImplementation(function (this: string, from, to) {
          const out = cut.call(this, from, to);
          steps += out.length;
          return out;
        }),
      ];
      try {
        redactProse(text);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      return steps;
    };
    for (const unit of [
      "API key: a or b ",
      "token: ",
      "Token: a. ",
      "password ",
      "the password is ",
      "user ana password ",
      "set ",
      "token-",
      "a/",
      "login and password ",
    ]) {
      const [one, two] = [10_000, 20_000].map((size) => work(unit.repeat(size / unit.length)));
      expect(two, unit).toBeLessThan(2.2 * one + 1_000);
    }
  });
});
