import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { prepareQaArtifactDirectory } from "../../src/worker/qa-artifacts.ts";
import { toolSchema, withRpcProcess } from "./fixtures/native-rpc.ts";

const fixture = `<!doctype html><meta charset="utf-8"><title>Factory canvas interaction proof</title>
<style>
body{margin:0;font:16px system-ui;background:#f6f7fa;color:#15283b}h1{margin:20px;font-size:22px}
button{position:absolute;left:30px;top:70px;padding:10px} .card{position:absolute;top:75px;width:65px;height:40px;background:white;border:1px solid #aaa;box-sizing:border-box}
.highlight{outline:3px solid #16a085}.group{position:absolute;left:330px;top:140px;width:260px;height:260px;border:3px dashed #8295aa;box-sizing:border-box;padding:12px}
.note{position:absolute;left:40px;top:160px;width:180px;height:120px;background:#fff0be;border:1px solid #d9c679;box-sizing:border-box}.header{height:30px;background:#ebd98b;cursor:grab;padding:0 8px;line-height:30px}textarea{width:164px;height:65px;margin:5px;border:0;background:transparent}
.resize{position:absolute;left:650px;top:160px;width:120px;height:160px;background:#cee6ef}.band{position:absolute;right:0;top:0;width:14px;height:100%;background:#79b6cc;cursor:ew-resize}.content{position:absolute;left:0;top:0;width:calc(100% - 4px);height:100%;background:#e0f0f5;pointer-events:auto;display:grid;place-items:center}
.status{position:absolute;left:30px;top:440px;line-height:1.9}dialog{border:1px solid #8295aa;border-radius:8px}
</style><h1>Factory canvas interaction proof</h1><button>Add top 2</button>
<div class="card" style="left:210px">1</div><div class="card" style="left:290px">2</div><div class="card" style="left:370px">3</div>
<div class="group">Expanded group</div><div class="note"><div class="header">Drag note header</div><textarea aria-label="Note text">Focus blocks dragging</textarea></div>
<div class="resize"><div class="band"></div><div class="content">Resize edge</div></div>
<div class="status"><output>Highlights: 0</output><br><output>Membership: outside</output><br><output>Width: 120</output></div><dialog><label>Node search<input></label></dialog>
<script>
const button=document.querySelector('button'), cards=[...document.querySelectorAll('.card')], outputs=document.querySelectorAll('output');
button.onmouseenter=()=>{cards.slice(0,2).forEach(c=>c.classList.add('highlight'));outputs[0].textContent='Highlights: 2'};
button.onmouseleave=()=>{cards.forEach(c=>c.classList.remove('highlight'));outputs[0].textContent='Highlights: 0'};
const note=document.querySelector('.note'), editor=document.querySelector('textarea'), group=document.querySelector('.group'), resize=document.querySelector('.resize');
let gesture;
document.querySelector('.header').onpointerdown=e=>{if(document.activeElement===editor)return;const r=note.getBoundingClientRect();gesture={kind:'note',x:e.clientX,y:e.clientY,left:r.left,top:r.top}};
document.querySelector('.band').onpointerdown=e=>{gesture={kind:'resize',x:e.clientX,width:resize.getBoundingClientRect().width}};
document.onpointermove=e=>{if(!gesture)return;if(gesture.kind==='note'){note.style.left=(gesture.left+e.clientX-gesture.x)+'px';note.style.top=(gesture.top+e.clientY-gesture.y)+'px'}else{resize.style.width=(gesture.width+e.clientX-gesture.x)+'px';outputs[2].textContent='Width: '+Math.round(resize.getBoundingClientRect().width)}};
document.onpointerup=()=>{if(gesture?.kind==='note'){const n=note.getBoundingClientRect(),g=group.getBoundingClientRect();outputs[1].textContent='Membership: '+(n.left>=g.left&&n.top>=g.top&&n.right<=g.right&&n.bottom<=g.bottom?'inside':'outside')}gesture=undefined};
document.onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.code==='KeyF'){e.preventDefault();document.querySelector('dialog').showModal();document.querySelector('input').focus()}};
</script>`;

// Failure inventory: missing coordinate tools, ignored hover/drag, focus preventing
// grouping, content intercepting the middle of a resize band, or lost key modifiers.
// This owns the installed MCP interaction contract; it does not assert product behavior.
test("installed QA MCP performs hover, focused-note recovery, edge resize and keyboard search", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_QA_CANVAS_SMOKE !== "1",
    "Opt in to the real installed-browser proof",
  );
  test.setTimeout(90_000);

  const root = await mkdtemp(join(process.cwd(), ".qa-canvas-proof-"));
  const artifacts = join(root, "artifacts");

  const server = createServer((_incoming, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(fixture);
  });

  try {
    await mkdir(artifacts);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), server.address());

    const config = await prepareQaArtifactDirectory(
      artifacts,
      fileURLToPath(new URL("../../tools/playwright-mcp.json", import.meta.url)),
    );

    const executable = process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH;
    const browserArgs = executable ? ["--executable-path", executable] : [];

    await withRpcProcess(
      process.execPath,
      [
        fileURLToPath(new URL("../../node_modules/@playwright/mcp/cli.js", import.meta.url)),
        "--config",
        config,
        "--headless",
        "--isolated",
        ...browserArgs,
      ],
      process.env,
      root,
      async (request, notify) => {
        await request(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "factory-canvas-proof", version: "1" },
          },
          v.object({}),
        );
        notify("notifications/initialized");

        async function tool(name: string, args: { [key: string]: string | number }) {
          const result = await request("tools/call", { name, arguments: args }, toolSchema);
          expect(result.isError, name).not.toBe(true);

          return result;
        }

        async function state(expected: string) {
          const result = await tool("browser_snapshot", {});

          const text = v
            .parse(
              v.array(v.object({ type: v.string(), text: v.optional(v.string()) })),
              result.content,
            )
            .map((item) => item.text ?? "")
            .join("\n");

          expect(text).toContain(expected);
        }

        try {
          await tool("browser_navigate", { url: `http://127.0.0.1:${address.port}` });
          await tool("browser_resize", { width: 1100, height: 650 });
          await tool("browser_take_screenshot", {});
          await tool("browser_mouse_move_xy", { x: 65, y: 85 });
          await state("Highlights: 2");
          await tool("browser_take_screenshot", {});
          await tool("browser_mouse_move_xy", { x: 20, y: 420 });
          await state("Highlights: 0");
          await tool("browser_mouse_click_xy", { x: 90, y: 220 });
          await tool("browser_mouse_drag_xy", { startX: 65, startY: 175, endX: 395, endY: 200 });
          await state("Membership: outside");
          await tool("browser_mouse_click_xy", { x: 20, y: 420 });
          await tool("browser_mouse_drag_xy", { startX: 65, startY: 175, endX: 395, endY: 200 });
          await state("Membership: inside");
          await tool("browser_mouse_drag_xy", { startX: 763, startY: 225, endX: 799, endY: 225 });
          await state("Width: 120");
          await tool("browser_mouse_drag_xy", { startX: 768, startY: 225, endX: 804, endY: 225 });
          await state("Width: 156");
          await tool("browser_take_screenshot", {});
          await tool("browser_press_key", { key: "Control+f" });
          await state('textbox "Node search"');
          await tool("browser_take_screenshot", {});
        } finally {
          await tool("browser_close", {});
        }
      },
    );

    const files = await readdir(artifacts, { recursive: true });
    const captures = files.filter((path) => /\.(png|webm)$/.test(path));
    expect(captures.filter((path) => path.endsWith(".png"))).toHaveLength(4);
    expect(captures.some((path) => path.endsWith(".webm"))).toBe(true);
    const receipts = [];

    for (const path of captures) {
      // eslint-disable-next-line no-await-in-loop -- Attach each real capture with its own digest.
      const bytes = await readFile(join(artifacts, path));
      // eslint-disable-next-line no-await-in-loop -- Preserve an independent repeatable artifact before cleanup.
      await testInfo.attach(path, {
        body: bytes,
        contentType: path.endsWith(".png") ? "image/png" : "video/webm",
      });
      receipts.push({
        path,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }

    await testInfo.attach("canvas-proof-receipt", {
      body: JSON.stringify({
        verified: [
          "hover highlights",
          "blur then header drag",
          "precise exposed edge resize",
          "modifier shortcut",
        ],
        modelTurns: 0,
        credentialsProvided: false,
        captures: receipts,
      }),
      contentType: "application/json",
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});
