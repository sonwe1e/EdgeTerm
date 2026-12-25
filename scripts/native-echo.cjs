// Local ConPTY responder. Use a new title AND a different block colour for each
// key. An unrelated prompt, timer or cursor repaint cannot satisfy either check.
const { stdin, stdout } = process;
stdin.setRawMode(true);
stdin.setEncoding("utf8");
let count = 0;
const colours = ["0;255;0", "255;0;255"];
function render() {
  stdout.write(
    "\x1b[H\x1b[48;2;" +
      colours[count % 2] +
      "m                  \x1b[0m\x1b]0;probe-" +
      count +
      "\x07",
  );
}
stdin.on("data", (chunk) => {
  for (const key of chunk) {
    if (key === "q") process.exit(0);
    if (key !== "a") process.exit(1);
    count++;
    render();
  }
});
stdout.write("\x1b[2J");
render();
