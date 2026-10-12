import { createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";
import * as v from "valibot";
import {
  DEPLOYMENT_QUERY_SCHEMA,
  DEPLOYMENT_RECEIPT_SCHEMA,
  type DeploymentQuery,
  type DeploymentReceipt,
} from "../../tools/qa-deployments.ts";

export interface DeploymentLookup {
  lookup(query: DeploymentQuery): Promise<DeploymentReceipt>;
}

/** The native agent receives only the existing helper socket, never provider credentials. */
export class QaDeployments implements DeploymentLookup {
  private readonly socketPath: string;
  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }
  async lookup(input: DeploymentQuery): Promise<DeploymentReceipt> {
    const query = v.parse(DEPLOYMENT_QUERY_SCHEMA, input);

    return new Promise((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      const decoder = new StringDecoder("utf8");
      let bytes = 0;
      let data = "";

      const fail = () => {
        socket.destroy();
        reject(new Error("Deployment helper unavailable"));
      };

      socket.setTimeout(120_000, fail);
      socket.on("error", fail);
      socket.on("connect", () => socket.write(JSON.stringify(query) + "\n"));
      socket.on("data", (chunk: Buffer) => {
        bytes += chunk.length;

        if (bytes > 128 * 1024) {
          fail();

          return;
        }

        data += decoder.write(chunk);

        if (!data.includes("\n")) {
          return;
        }

        socket.end();

        try {
          const reply = v.parse(
            v.object({ ok: v.literal(true), result: DEPLOYMENT_RECEIPT_SCHEMA }),
            JSON.parse(data.split("\n", 1)[0] ?? ""),
          );

          if (reply.result.repository !== query.repository) {
            fail();

            return;
          }

          resolve(reply.result);
        } catch {
          fail();
        }
      });
      socket.on("end", () => {
        if (!data.includes("\n")) {
          fail();
        }
      });
    });
  }
}
