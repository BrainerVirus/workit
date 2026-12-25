// What the agent asked for decides what of the reply is read
// (docs/specs/requests.md, rule 9). All pairs are made up.
import { expect, test } from "bun:test";
import { askedFor } from "@/packages/workit-core/src/forge/redact";
import { isLeftOf, replyLeft } from "@/packages/workit-core/src/hooks/requests-asked";

/** What the small model gets of `reply` after `answer`; null when it is held back. */
const sent = (answer: string, reply: string): string | null => {
  const kind = askedFor(answer);
  return kind ? replyLeft(reply, kind) : reply;
};

const READ: ReadonlyArray<[answer: string, reply: string]> = [
  ["Paste the code here and I will look.", "make the footer blue"],
  ["Paste the code here and I will look.", "dark mode"],
  ["Please paste the code.", "the export button does nothing on small screens"],
  ["Can you send me the code of the function?", "sort the list by date"],
  ["Share the code of the login component, please.", "add a menu to the page"],
  ["Could you paste the source code?", "never mind, just rename the file"],
  ["Paste the code block that fails.", "it fails on port 8080, fix that"],
  ["Give me the relevant code snippet.", "shouldn't the menu stay open?"],
  ["Send me the code and I will check the login page.", "version 2.4.0 fails, fix it"],
  ["Pega el código aquí.", "agrega un botón para imprimir"],
  ["¿Puedes pegar el código del componente?", "el filtro no hace nada"],
  ["Envíame el código de la función.", "cambia el color del pie"],
  ["Pásame el fragmento de código.", "ordena la lista por fecha"],
  ["Cole o código aqui.", "adicione um botão para imprimir"],
  ["Você pode colar o trecho de código?", "o filtro não faz nada"],
  ["Me envie o código da função.", "mude a cor do rodapé"],
  ["Should I commit the code?", "yes, commit it"],
  // A secret was asked for, and the reply is plainly something else.
  ["What is the password?", "please add a menu to the page"],
  ["Enter the verification code.", "the export button does nothing on small screens"],
  ["Enter the verification code.", "yes"],
  ["Escribe el código de verificación.", "agrega un menú a la página"],
  ["Digite o código que você recebeu.", "adicione um menu na página"],
];

test.each(READ)("After %p, the message %p is read as it is", (answer, reply) => {
  expect(sent(answer, reply)).toBe(reply);
});

const APART: ReadonlyArray<[answer: string, reply: string, secret: string, wish: string]> = [
  ["Enter the 6-digit code.", "482913, and make the footer blue", "482913", "make the footer blue"],
  ["Enter the code from your phone.", "it's 482 913. add a menu to the page", "482", "add a menu"],
  ["Paste the code from the SMS.", "X7K9Q2 and please sort the list", "X7K9", "sort the list"],
  ["What is the password?", "gatito, and make the footer blue", "gatito", "make the footer blue"],
  ["What is the password?", "it is gatito. fix the header too", "gatito", "fix the header"],
  ["What is the password?", "use gatito, then add a menu to the page", "gatito", "add a menu"],
  ["What is the password?", "make the footer blue (gatito)", "gatito", "make the footer"],
  ["I need the API key.", "zq81-kk20-aa, and rename the settings page", "zq81", "rename the set"],
  ["¿Cuál es la contraseña?", "es gatito, y agrega un menú nuevo", "gatito", "agrega un menú"],
  ["Escribe el código que te llegó.", "482913 y cambia el color del pie", "482913", "cambia el"],
  ["Qual é a senha?", "é gatito, e mude a cor do rodapé", "gatito", "mude a cor"],
  ["Digite o código do SMS.", "482913 e adicione um menu novo", "482913", "adicione um menu"],
  ["Enter the code.", "four eight two nine, and fix the header please", "eight", "fix the header"],
  ["What is the password?", "please use gatito and add a menu", "gatito", "add a menu"],
  ["Enter the code.", "48.29.13, and fix the header", "29", "fix the header"],
  ["Paste the code here.", "hunter2 and fix the footer", "hunter2", "fix the footer"],
  // Nobody said what code: a number is cut all the same.
  ["Paste the code here.", "482913 and make the footer blue", "482913", "make the footer blue"],
];

test.each(APART)("After %p, of %p the value is cut out", (answer, reply, secret, wish) => {
  const text = sent(answer, reply);
  expect(text).toContain(wish);
  expect(text).not.toContain(secret);
  expect(isLeftOf(text!, reply)).toBe(true);
});

const HELD: ReadonlyArray<[answer: string, reply: string]> = [
  ["What is the password?", "gatito"],
  ["What is the password?", "gatito azul"],
  ["What is the password?", "it is gatito"],
  ["What is the password?", "use gatito for the lab"],
  ["What password do you want?", "make it gatito"],
  ["What password do you want?", "i want gatito please"],
  ["What is the password?", "it should be gatito"],
  ["What is the password?", "keep gatito for now"],
  ["What is the password?", "please add gatito to the env file"],
  ["What is the password?", "I changed it to gatito, please add a menu to the page"],
  ["¿Cuál es la contraseña?", "quiero que sea gatito"],
  // Not the secret, but nobody can tell, and a wish must not go without a trace.
  ["What is the password?", "I don't have one, make it optional"],
  ["What is the password?", "tabs, menus, and make the footer blue"],
  ["What is the passphrase?", "correct horse battery staple"],
  ["What is the passphrase?", "my gatito has blue shoes"],
  ["What is the password?", "gatito please fix the header"],
  ["What is the password?", "make the footer blue and gatito is the one"],
  ["Please enter the verification code.", "gatito rojo"],
  ["Please enter the 6-digit code.", "ok 482913"],
  ["Type the code you received.", "code X7K9Q2"],
  ["I sent you an SMS. Paste the code here.", "blue gatito stone"],
  ["Open the browser, sign in and paste the code.", "WXYZ-gatito"],
  ["Paste the code here.", "X7K9Q2"],
  ["Paste the code here.", "ok 482913"],
  ["Give me your API key.", "zq81kk20aa"],
  ["What is your PIN?", "four eight two nine"],
  ["¿Cuál es la contraseña?", "es gatito azul"],
  ["Pega aquí el código que recibiste.", "es 482913"],
  ["Dime el código de seguridad.", "gatito rojo"],
  ["Qual é a senha?", "gatito azul"],
  ["Me passe o código de verificação.", "é 482913"],
  ["Informe o código enviado por e-mail.", "X7K9Q2 obrigado"],
];

test.each(HELD)("After %p, the message %p is held back", (answer, reply) => {
  expect(sent(answer, reply)).toBeNull();
});

test("A message with a part cut out is found by its words, another one is not", () => {
  expect(isLeftOf("[...] and fix it", "482913 and fix it")).toBe(true);
  expect(isLeftOf("[...] and fix it", "482913 and drop it")).toBe(false);
  expect(isLeftOf("fix it [...] it", "fix it")).toBe(false);
  expect(isLeftOf("", "fix it")).toBe(false);
});
