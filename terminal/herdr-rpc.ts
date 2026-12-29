import { createConnection } from "node:net";

/** Internal transport shared by the placement and topology adapters. No retries. */
export async function requestHerdr<T>(
  socketPath: string,
  method: string,
  params: object,
): Promise<T> {
  const socket = createConnection(socketPath);
  let deadline: ReturnType<typeof setTimeout>;
  try {
    return await new Promise<T>((resolve, reject) => {
      deadline = setTimeout(
        () => reject(new Error("Herdr did not answer within 5 seconds.")),
        5000,
      );
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("error", reject);
      socket.on("end", () => reject(new Error("Herdr closed without a complete reply.")));
      socket.on("connect", () => {
        socket.write(JSON.stringify({ id: "placement", method, params }) + "\n");
      });
      socket.on("data", (chunk) => {
        buffer += chunk;
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        try {
          const reply = JSON.parse(buffer.slice(0, end));
          if (reply.error) {
            reject(Object.assign(new Error(reply.error.message), { code: reply.error.code }));
          } else {
            resolve(reply.result);
          }
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    clearTimeout(deadline!);
    socket.destroy();
  }
}
