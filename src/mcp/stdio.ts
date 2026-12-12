// Standalone child. Keep this entry free of project imports so source and built launches both work.
import { connect } from "node:net";
import { createInterface } from "node:readline";

const token = process.env.AGENT_PASSAGE_TOKEN;
const socket = connect(Number(process.env.AGENT_PASSAGE_PORT), "127.0.0.1");
const input = createInterface({ input: process.stdin });
input.pause();
function send(frame: unknown) {
  socket.write(JSON.stringify({ token, ...(frame as object) }) + "\n");
}
socket.once("connect", () => send({ hello: true }));
createInterface({ input: socket }).on("line", (line) => {
  const { ready, message, ack } = JSON.parse(line);
  if (ready) {
    input.resume();
    return;
  }
  process.stdout.write(JSON.stringify(message) + "\n", (error) => {
    if (!error && ack && !socket.destroyed) send({ ack });
  });
});
input.on("line", (line) => send({ line }));
input.on("close", () => socket.end());
socket.on("error", () => {
  process.exitCode = 1;
});
socket.on("close", () => {
  input.close();
  process.stdin.destroy();
});
process.stdout.on("error", () => socket.destroy());
