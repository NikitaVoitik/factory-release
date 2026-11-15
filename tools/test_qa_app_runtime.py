"""Real Linux/root/Docker contract; synthetic credentials, no model turns.

Run with FACTORY_QA_APP_SMOKE=1 as root on an isolated Docker-capable host.
Failure cases: wrong profile/ports, staging DB fallback, absent pgvector,
unready services, readable backend secrets, editable envs, leaked logs,
a signaling secret that differs from the server's or reaches logs, an
unreachable signaling port, a client still pointed at staging signaling,
missing/editable/leaked GitHub Packages npm auth, interrupted commands left
running in app containers, or dependencies left behind after release/crash.
The agent owns the workspace tree, so after validation it can swap any
directory for a symlink. Failure cases: a root app container that sees or
writes a host directory the agent swapped in for its workspace; release that
chowns, unmounts or follows a swapped-in host path; release that leaves an
env mount behind after the agent moved its checkout.
Existing credential-copy
tests cannot exercise these application and container lifecycle contracts.
"""

import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parent.parent


@unittest.skipUnless(os.environ.get("FACTORY_QA_APP_SMOKE") == "1", "Opt-in real root/Linux/Docker proof")
class QaAppRuntimeContract(unittest.TestCase):
    def setUp(self):
        self.assertEqual(os.geteuid(), 0)
        self.assertEqual(os.uname().sysname, "Linux")
        self.temp = tempfile.TemporaryDirectory(prefix="qa-app-contract-", dir="/var/lib")
        self.addCleanup(self.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o755)
        self.workspaces = self.root / "workspaces"
        self.workspaces.mkdir()
        os.chown(self.workspaces, 65534, 65534)
        self.workspace = self.workspaces / "attempt"
        self.workspace.mkdir(mode=0o700)
        os.chown(self.workspace, 65534, 65534)
        self.bases = self.root / "bases"
        self.bases.mkdir(mode=0o700)
        self.secret = "synthetic-private-key-" + uuid.uuid4().hex
        for repo in ("client", "server", "parser", "social-data-package"):
            path = self.workspace / repo
            path.mkdir()
            os.chown(path, 65534, 65534)
            base = self.bases / (repo + ".env")
            base.write_text(
                "DB_HOST=must-not-contact-staging.invalid\nDB_PORT=1\n"
                "DB_NAME=wrong_database\nDB_PASS=wrong_password\n"
                "REDIS_HOST=must-not-contact-staging.invalid\nREDIS_PORT=1\n"
                "OPENAI_API_KEY='" + self.secret + "'\n"
                "PRODUCT_STAGING_QA_PASSWORD='" + self.secret + "'\n"
                "FIXTURE_JSON='{\"quote\": \"literal\", \"slash\": \"a\\nb\"}'\n"
                "NEXT_PUBLIC_API_URL=https://wrong.invalid\n"
                "BACKEND_URL=https://wrong.invalid\n"
                "NEXT_PUBLIC_APP_URL=http://127.0.0.1:1\n"
                "NEXT_PUBLIC_SIGNALING_URL=wss://signaling.staging.invalid\n"
                "COLLAB_JWT_SECRET='" + self.secret + "-collab'\n"
            )
            base.chmod(0o600)
        # Signaling has no uploaded snapshot; Factory writes its whole profile.
        signaling = self.workspace / "signaling"
        signaling.mkdir()
        os.chown(signaling, 65534, 65534)
        self.github_token = "ghp_" + uuid.uuid4().hex + uuid.uuid4().hex
        token = self.bases / "github-packages.token"
        token.write_text(self.github_token)
        token.chmod(0o600)
        self.socket = self.root / "runtime.sock"
        self.config = self.root / "config.json"
        self.config.write_text(json.dumps({
            "uid": 65534, "gid": 65534,
            "workspaceRoot": str(self.workspaces), "baseRoot": str(self.bases),
            "stateRoot": str(self.root / "state"), "socket": str(self.socket),
        }))
        self.config.chmod(0o600)
        self.log = (self.root / "service.log").open("wb")
        # Match the installed root service's private umask: the sanitized client
        # env must remain readable while backend snapshots stay private.
        self.service = subprocess.Popen(
            [shutil.which("node"), str(ROOT / "tools/qa-app-runtime.ts"), str(self.config)],
            stdout=self.log, stderr=self.log, umask=0o077,
        )
        deadline = time.monotonic() + 10
        while not self.socket.exists():
            if self.service.poll() is not None:
                self.fail("Runtime service failed before opening its socket")
            if time.monotonic() >= deadline:
                self.fail("Runtime service socket deadline exceeded")
            time.sleep(0.05)
        self.run_id = str(uuid.uuid4())

    def request(self, **body):
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(300)
            s.connect(str(self.socket))
            s.sendall(json.dumps(body).encode() + b"\n")
            data = b""
            while b"\n" not in data:
                chunk = s.recv(65536)
                self.assertTrue(chunk, "Runtime connection closed before its receipt")
                data += chunk
            reply = json.loads(data.split(b"\n", 1)[0])
        self.assertNotIn(self.secret, json.dumps(reply))
        self.assertNotIn(self.github_token, json.dumps(reply))
        return reply

    def prepare(self, backend):
        local = {"signalingUrl": "http://localhost:43873"} if backend == "local" else {}
        reply = self.request(action="prepare", runId=self.run_id, ownerPid=os.getpid(),
                             workspace=str(self.workspace), client="local", backend=backend,
                             webUrl="http://localhost:43871", apiUrl=(
                                 "http://localhost:43872" if backend == "local"
                                 else "https://api.staging.example.com"), **local)
        self.assertTrue(reply["ok"], "Profile preparation must succeed")
        return reply["result"]

    def reachable(self, port, body):
        import urllib.request
        deadline = time.monotonic() + 20
        while True:
            try:
                with urllib.request.urlopen("http://127.0.0.1:" + str(port), timeout=1) as response:
                    self.assertEqual(response.read(), body)
                return
            except OSError:
                if time.monotonic() >= deadline:
                    self.fail("Agent-selected app did not become reachable on " + str(port))
                time.sleep(0.05)

    def as_agent(self, code, *args):
        def identity():
            os.setgroups([])
            os.setgid(65534)
            os.setuid(65534)
        return subprocess.run(["/usr/bin/python3", "-c", code, *map(str, args)],
                              preexec_fn=identity, capture_output=True, text=True)

    def test_deployment_credentials_arrive_after_helper_start_and_refresh_privately(self):
        # systemd starts the helper before the worker's credential-sync ExecStartPre.
        # A live helper must therefore accept the freshly installed/rotated file.
        self.service.terminate()
        self.service.wait(timeout=30)
        self.socket.unlink(missing_ok=True)
        deployment_file = self.bases / "deployments.json"
        config = json.loads(self.config.read_text())
        config["deploymentConfigPath"] = str(deployment_file)
        self.config.write_text(json.dumps(config))
        self.service = subprocess.Popen(
            [shutil.which("node"), str(ROOT / "tools/qa-app-runtime.ts"), str(self.config)],
            stdout=self.log, stderr=self.log, umask=0o077,
        )
        deadline = time.monotonic() + 10
        while not self.socket.exists():
            self.assertIsNone(self.service.poll(), "Missing credentials must not prevent helper startup")
            if time.monotonic() >= deadline:
                self.fail("Deployment helper socket deadline exceeded")
            time.sleep(0.05)
        self.assertFalse(self.request(action="get_active_deployment", repository="client")["ok"])
        deployment_file.write_text(json.dumps({"vercelToken": self.secret, "targets": []}))
        deployment_file.chmod(0o600)
        for operation in ("read", "write"):
            attempt = self.as_agent(
                "import sys; open(sys.argv[1], 'r' if sys.argv[2]=='read' else 'w')",
                deployment_file, operation,
            )
            self.assertNotEqual(attempt.returncode, 0)
        reply = self.request(action="get_active_deployment", repository="client")
        self.assertTrue(reply["ok"])
        self.assertEqual(reply["result"]["status"], "unconfigured")
        deployment_file.write_text(json.dumps({"vercelToken": self.secret, "targets": "invalid"}))
        self.assertFalse(self.request(action="get_active_deployment", repository="client")["ok"])
        deployment_file.write_text(json.dumps({"vercelToken": self.secret, "targets": []}))
        self.assertTrue(self.request(action="get_active_deployment", repository="client")["ok"])
        self.assertNotIn(self.secret, (self.root / "service.log").read_text())
        self.contract_passed = True

    def test_staging_profile_is_readable_immutable_and_creates_no_dependencies(self):
        receipt = self.prepare("staging")
        self.assertEqual(receipt["dependencies"], [])
        profile = self.workspace / "client/.env"
        read = self.as_agent("import sys; print(open(sys.argv[1]).read())", profile)
        self.assertEqual(read.returncode, 0)
        self.assertIn("NEXT_PUBLIC_API_URL=/api/proxy", read.stdout)
        self.assertIn("NEXT_PUBLIC_REACT_SCAN_DISABLED=true", read.stdout)
        self.assertIn("BACKEND_URL=https://api.staging.example.com", read.stdout)
        self.assertIn("NEXT_PUBLIC_APP_URL=http://localhost:43871", read.stdout)
        self.assertNotIn(self.secret, read.stdout)
        self.assertNotIn("PRODUCT_STAGING_QA_PASSWORD", read.stdout)
        for code in ["open(sys.argv[1],'w').write('changed')", "os.unlink(sys.argv[1])"]:
            result = self.as_agent("import sys,os; " + code, profile)
            self.assertNotEqual(result.returncode, 0)
        manifest = self.workspace / ".qa-app-runtime.json"
        manifest.write_text(json.dumps({"socket": str(self.socket), "runId": self.run_id}))
        manifest.chmod(0o400)
        os.chown(manifest, 65534, 65534)
        cli = self.as_agent(
            "import subprocess,sys; p=subprocess.run(sys.argv[1:]); sys.exit(p.returncode)",
            shutil.which("node"), ROOT / "tools/qa-app-command.ts", "--manifest", manifest,
            "exec", "client", "--", "node", "-e",
            "console.log(JSON.stringify({url:process.env.BACKEND_URL,"
            "privateMissing:process.env.PRODUCT_STAGING_QA_PASSWORD===undefined}));",
        )
        self.assertEqual(cli.returncode, 0, cli.stderr)
        self.assertEqual(json.loads(cli.stdout), {"url": "https://api.staging.example.com", "privateMissing": True})
        for repo in ("server", "signaling"):
            self.assertFalse(self.request(action="run", runId=self.run_id, repository=repo,
                                          command=["node", "-e", "process.exit(0)"])["ok"])
        self.assertIn("NEXT_PUBLIC_SIGNALING_URL=wss://signaling.staging.invalid", read.stdout)
        check = "import { verifyQaAppRuntimeCleanup } from '" + str(ROOT / "src/worker/qa-app-runtime.ts") + "';" + \
                "await verifyQaAppRuntimeCleanup({FACTORY_QA_APP_RUNTIME_SOCKET:process.argv[1]});"
        gate = self.as_agent("import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:]).returncode)",
                             shutil.which("node"), "--input-type=module", "-e", check, self.socket)
        self.assertNotEqual(gate.returncode, 0)
        self.assertTrue(self.request(action="release", runId=self.run_id)["ok"])
        gate = self.as_agent("import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:]).returncode)",
                             shutil.which("node"), "--input-type=module", "-e", check, self.socket)
        self.assertEqual(gate.returncode, 0)
        # Exercise the production worker handoff as the real nonroot identity.
        actor = "import { QaAppRuntime, verifyQaAppRuntimeCleanup } from '" + str(ROOT / "src/worker/qa-app-runtime.ts") + "';" + r"""
import fs from 'node:fs/promises';
const [socket,workspace,helper] = process.argv.slice(1);
const app = new QaAppRuntime(socket);
let gated = false;
try {
 await app.prepare(workspace,{client:'local',backend:'staging'},
  {web:{url:'http://127.0.0.1:43871'},api:{url:'https://api.staging.example.com'}},helper);
 const profile = await fs.readFile(workspace+'/client/.env','utf8');
 if (!profile.includes('BACKEND_URL=https://api.staging.example.com') || profile.includes('PRODUCT_STAGING_QA_PASSWORD')) process.exitCode=48;
 try { await verifyQaAppRuntimeCleanup({FACTORY_QA_APP_RUNTIME_SOCKET:socket}); }
 catch { gated = true; }
 if (!gated) process.exitCode=49;
} finally { await app.release(); }
await verifyQaAppRuntimeCleanup({FACTORY_QA_APP_RUNTIME_SOCKET:socket});
const leftovers = (await fs.readdir(workspace)).filter(name=>/^\.qa-app-runtime-.*\.json$/.test(name));
if (leftovers.length) process.exitCode=50;
console.log('worker-handoff-and-release-verified');
"""
        handoff = self.as_agent("import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:]).returncode)",
                                shutil.which("node"), "--input-type=module", "-e", actor,
                                self.socket, self.workspace, ROOT / "tools/qa-app-command.ts")
        self.assertEqual(handoff.returncode, 0, handoff.stderr)
        self.assertIn("worker-handoff-and-release-verified", handoff.stdout)
        self.contract_passed = True

    def test_local_services_override_staging_and_are_private_then_cleaned_up(self):
        receipt = self.prepare("local")
        self.assertEqual(set(receipt["dependencies"]), {"postgres", "redis"})
        read = self.as_agent("import sys; open(sys.argv[1]).read()", self.workspace / "server/.env")
        self.assertNotEqual(read.returncode, 0)
        for repo in ("server", "parser"):
            result = self.as_agent("import sys; open(sys.argv[1],'w').write('changed')",
                                   self.workspace / repo / ".env")
            self.assertNotEqual(result.returncode, 0)
        # Install clients through the same agent command boundary used for builds/migrations.
        install = self.request(action="run", runId=self.run_id, repository="server", command=[
            "npm", "install", "--prefix", "/tmp/qa-probe", "--no-audit", "--no-fund",
            "pg@8.16.3", "redis@5.8.2", "dotenv@17.3.1",
        ])
        self.assertTrue(install["ok"])
        self.assertEqual(install["result"]["exitCode"], 0)
        probe = r"""
const { Client } = require('/tmp/qa-probe/node_modules/pg');
const { createClient } = require('/tmp/qa-probe/node_modules/redis');
(async () => {
 const file = require('/tmp/qa-probe/node_modules/dotenv').parse(require('fs').readFileSync('.env'));
 if (file.FIXTURE_JSON !== process.env.FIXTURE_JSON) process.exit(44);
 const pg = new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),
  user:process.env.DB_USER,password:process.env.DB_PASS,database:process.env.DB_NAME});
 await pg.connect();
 const result = await pg.query("SELECT current_database() AS db, '[1,2]'::vector AS v");
 if (result.rows[0].db !== 'factory_qa' || result.rows[0].v !== '[1,2]') process.exit(41);
 await pg.query('CREATE TABLE probe (value text)');
 await pg.query("INSERT INTO probe VALUES ('isolated')");
 await pg.end();
 const redis = createClient({socket:{host:process.env.REDIS_HOST,port:Number(process.env.REDIS_PORT)}});
 await redis.connect(); await redis.set('qa-probe','isolated');
 if (await redis.get('qa-probe') !== 'isolated') process.exit(42);
 await redis.quit();
 console.log('local-database-and-cache-verified');
 console.log(process.env.OPENAI_API_KEY);
})().catch(() => process.exit(43));
"""
        run = self.request(action="run", runId=self.run_id, repository="server", command=["node", "-e", probe])
        self.assertTrue(run["ok"])
        self.assertEqual(run["result"]["exitCode"], 0)
        self.assertIn("local-database-and-cache-verified", run["result"]["output"])
        self.assertIn("[REDACTED]", run["result"]["output"])
        parser = self.request(action="run", runId=self.run_id, repository="parser", command=[
            "node", "-e", r"""
const net = require('net');
function get(host, port) {
 return new Promise((resolve,reject) => {
  const socket = net.createConnection({host,port:Number(port)});
  socket.setTimeout(5000,()=>socket.destroy(new Error('cache deadline')));
  socket.on('connect',()=>socket.write('GET qa-probe\r\n'));
  socket.on('error',reject);
  socket.on('data',data=>{socket.end();resolve(data.toString());});
 });
}
(async()=>{
 if (!process.versions.node.startsWith('24.')) process.exit(45);
 const local = await get(process.env.REDIS_HOST,process.env.REDIS_PORT);
 const main = await get(process.env.REDIS_MAIN_SERVICE_HOST,process.env.REDIS_MAIN_SERVICE_PORT);
 if (local !== '$8\r\nisolated\r\n' || main !== '$8\r\nisolated\r\n') process.exit(46);
 console.log('parser-shares-server-cache-verified');
})().catch(()=>process.exit(47));
""",
        ])
        self.assertTrue(parser["ok"])
        self.assertEqual(parser["result"]["exitCode"], 0)
        self.assertIn("parser-shares-server-cache-verified", parser["result"]["output"])
        other_env = self.request(action="run", runId=self.run_id, repository="client", command=[
            "node", "-e", "process.stdout.write(require('fs').readFileSync('/workspace/server/.env','utf8'))",
        ])
        self.assertTrue(other_env["ok"])
        self.assertEqual(other_env["result"]["exitCode"], 0)
        self.assertEqual(other_env["result"]["output"], "")
        # The agent chooses startup, and the host browser can reach that app.
        start = self.request(action="start", runId=self.run_id, repository="server", command=[
            "node", "-e", "require('http').createServer((q,s)=>s.end('qa-app-ready'))"
            ".listen(Number(process.env.APP_PORT),'0.0.0.0')",
        ])
        self.assertTrue(start["ok"])
        self.reachable(43872, b"qa-app-ready")
        unknown = self.request(action="run", runId=self.run_id, repository="../server", command=["node"])
        self.assertFalse(unknown["ok"])
        released = self.request(action="release", runId=self.run_id)
        self.assertTrue(released["ok"])
        self.assertTrue(released["result"]["cleaned"])
        self.assertFalse((self.workspace / "server/.env").exists())
        # Independently query the daemon; a cleanup receipt alone isn't proof.
        for kind in ("container", "network", "volume"):
            r = subprocess.run(["docker", kind, "ls", "-q", "--filter",
                                "label=product.factory.qa-run=" + self.run_id], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0)
            self.assertEqual(r.stdout.strip(), "")
        self.contract_passed = True

    def test_local_signaling_shares_a_generated_secret_with_the_server_and_is_reachable(self):
        # ECM-2598: the server issued collab tickets with a secret no local profile had,
        # and the client could reach no local signaling server to verify them.
        self.prepare("local")
        profile = self.workspace / "signaling/.env"
        for code in ["open(sys.argv[1]).read()", "open(sys.argv[1],'w').write('changed')"]:
            self.assertNotEqual(self.as_agent("import sys; " + code, profile).returncode, 0)
        client = self.as_agent("import sys; print(open(sys.argv[1]).read())", self.workspace / "client/.env")
        self.assertEqual(client.returncode, 0)
        self.assertIn("NEXT_PUBLIC_SIGNALING_URL=ws://localhost:43873", client.stdout)
        self.assertIn("NEXT_PUBLIC_SIGNALING_HTTP_URL=http://localhost:43873", client.stdout)
        self.assertNotIn("signaling.staging.invalid", client.stdout)
        describe = ("const crypto=require('crypto');const s=process.env.COLLAB_JWT_SECRET||'';"
                    "console.log(JSON.stringify({digest:crypto.createHash('sha256').update(s).digest('hex'),"
                    "length:s.length,port:process.env.PORT||null,node:process.versions.node.split('.')[0],"
                    "staging:process.env.OPENAI_API_KEY!==undefined,"
                    "npm:process.env.NPM_CONFIG_USERCONFIG!==undefined}))")
        seen = {}
        for repo in ("signaling", "server"):
            reply = self.request(action="run", runId=self.run_id, repository=repo, command=["node", "-e", describe])
            self.assertTrue(reply["ok"])
            self.assertEqual(reply["result"]["exitCode"], 0)
            seen[repo] = json.loads(reply["result"]["output"])
        self.assertGreaterEqual(seen["signaling"]["length"], 32)
        self.assertEqual(seen["signaling"]["digest"], seen["server"]["digest"])
        stale = hashlib.sha256((self.secret + "-collab").encode()).hexdigest()
        self.assertNotEqual(seen["server"]["digest"], stale, "Factory's secret must replace the snapshot's")
        self.assertEqual(seen["signaling"]["port"], "43873")
        self.assertEqual(seen["signaling"]["node"], "22")
        self.assertFalse(seen["signaling"]["staging"], "Signaling must not receive another repository's snapshot")
        self.assertFalse(seen["signaling"]["npm"])
        leaked = self.request(action="run", runId=self.run_id, repository="signaling",
                              command=["node", "-e", "console.log(process.env.COLLAB_JWT_SECRET)"])
        self.assertEqual(leaked["result"]["output"].strip(), "[REDACTED]")
        start = self.request(action="start", runId=self.run_id, repository="signaling", command=[
            "node", "-e", "require('http').createServer((q,s)=>s.end('signaling-ready'))"
            ".listen(Number(process.env.PORT),'0.0.0.0')",
        ])
        self.assertTrue(start["ok"])
        self.reachable(43873, b"signaling-ready")
        inspected = subprocess.run(["docker", "inspect", "-f", "{{.HostConfig.Memory}}",
                                    "qa-app-signaling-" + self.run_id], capture_output=True, text=True)
        self.assertEqual(int(inspected.stdout), 3 * 1024 ** 3)
        self.assertTrue(self.request(action="release", runId=self.run_id)["ok"])
        self.assertFalse(profile.exists())
        self.contract_passed = True

    def test_worker_handoff_publishes_local_signaling(self):
        actor = "import { QaAppRuntime } from '" + str(ROOT / "src/worker/qa-app-runtime.ts") + "';" + r"""
import fs from 'node:fs/promises';
const [socket,workspace,helper] = process.argv.slice(1);
const app = new QaAppRuntime(socket);
try {
 const instructions = await app.prepare(workspace,{client:'local',backend:'local'},
  {web:{url:'http://localhost:43871'},api:{url:'http://localhost:43872'},
   signaling:{url:'http://localhost:43873'}},helper);
 const profile = await fs.readFile(workspace+'/client/.env','utf8');
 if (!profile.includes('NEXT_PUBLIC_SIGNALING_URL=ws://localhost:43873')) process.exitCode=51;
 if (!instructions.includes('signaling 43873')) process.exitCode=52;
 console.log('signaling-handoff-verified');
} finally { await app.release(); }
"""
        handoff = self.as_agent("import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:]).returncode)",
                                shutil.which("node"), "--input-type=module", "-e", actor,
                                self.socket, self.workspace, ROOT / "tools/qa-app-command.ts")
        self.assertEqual(handoff.returncode, 0, handoff.stderr)
        self.assertIn("signaling-handoff-verified", handoff.stdout)
        self.contract_passed = True

    def test_local_signaling_endpoint_is_required_distinct_and_local(self):
        def attempt(backend, api, **extra):
            return self.request(action="prepare", runId=self.run_id, ownerPid=os.getpid(),
                                workspace=str(self.workspace), client="local", backend=backend,
                                webUrl="http://localhost:43871", apiUrl=api, **extra)
        for backend, api, extra in (
            ("local", "http://localhost:43872", {}),
            ("local", "http://localhost:43872", {"signalingUrl": "http://localhost:43872"}),
            ("local", "http://localhost:43872", {"signalingUrl": "http://localhost:43871"}),
            ("local", "http://localhost:43872", {"signalingUrl": "http://signaling.invalid:43873"}),
            ("staging", "https://api.staging.example.com", {"signalingUrl": "http://localhost:43873"}),
        ):
            with self.subTest(backend=backend, extra=extra):
                self.assertFalse(attempt(backend, api, **extra)["ok"])
                self.assertFalse((self.workspace / "client/.env").exists())
        self.contract_passed = True

    def test_private_packages_npm_auth_is_read_only_redacted_and_backend_only(self):
        self.prepare("local")
        for repo in ("server", "parser", "social-data-package"):
            # Candidate repositories keep their own scope registry in project config.
            for name, text in ((".npmrc", "@example-org:registry=https://npm.pkg.github.com\n"),
                               ("package.json", '{"name":"probe","private":true}\n')):
                (self.workspace / repo / name).write_text(text)
                os.chown(self.workspace / repo / name, 65534, 65534)
        for repo in ("server", "parser", "social-data-package"):
            with self.subTest(repo=repo):
                def run(*command):
                    reply = self.request(action="run", runId=self.run_id, repository=repo,
                                         command=list(command))
                    self.assertTrue(reply["ok"])
                    return reply["result"]
                userconfig = run("npm", "config", "get", "userconfig", "--update-notifier=false")
                self.assertEqual(userconfig["exitCode"], 0)
                self.assertEqual(userconfig["output"].strip(), "/run/factory/npmrc")
                registry = run("npm", "config", "get", "@example-org:registry", "--update-notifier=false")
                self.assertEqual(registry["exitCode"], 0)
                self.assertTrue(registry["output"].strip().startswith("https://npm.pkg.github.com"))
                content = run("sh", "-c", 'cat "$NPM_CONFIG_USERCONFIG"')
                self.assertEqual(content["exitCode"], 0)
                self.assertEqual(content["output"], "//npm.pkg.github.com/:_authToken=[REDACTED]\n")
                write = run("sh", "-c", 'echo changed >> "$NPM_CONFIG_USERCONFIG"')
                self.assertNotEqual(write["exitCode"], 0)
                inspected = subprocess.run(["docker", "inspect", "qa-app-" + repo + "-" + self.run_id],
                                           capture_output=True, text=True)
                self.assertEqual(inspected.returncode, 0)
                details = json.loads(inspected.stdout)[0]
                self.assertNotIn(self.github_token, json.dumps(details["Config"]["Env"]))
                self.assertIn("NPM_CONFIG_USERCONFIG=/run/factory/npmrc", details["Config"]["Env"])
                mount = [m for m in details["Mounts"] if m["Destination"] == "/run/factory/npmrc"]
                self.assertEqual(len(mount), 1)
                self.assertFalse(mount[0]["RW"])
                source = Path(mount[0]["Source"])
                self.assertFalse(source.is_relative_to(self.workspace))
                self.assertEqual(source.read_text(),
                                 "//npm.pkg.github.com/:_authToken=" + self.github_token + "\n")
                info = source.stat()
                self.assertEqual((info.st_uid, info.st_mode & 0o777), (0, 0o600))
        for repo in ("server", "parser", "social-data-package"):
            self.assertNotIn(self.github_token, (self.workspace / repo / ".env").read_text())
        client = self.request(action="run", runId=self.run_id, repository="client", command=[
            "node", "-e", "console.log(process.env.NPM_CONFIG_USERCONFIG===undefined &&"
            " !require('fs').existsSync('/run/factory/npmrc'))",
        ])
        self.assertEqual(client["result"]["output"].strip(), "true")
        state = self.root / "state" / self.run_id
        self.assertTrue((state / "npmrc").exists())
        self.assertTrue(self.request(action="release", runId=self.run_id)["ok"])
        self.assertFalse(state.exists(), "Release must remove the per-run npm auth file")
        self.assertNotIn(self.github_token, (self.root / "service.log").read_text())
        self.contract_passed = True

    def test_missing_or_malformed_packages_token_fails_without_creating_services(self):
        token = self.bases / "github-packages.token"
        for hazard in ("missing", "malformed", "public"):
            with self.subTest(hazard=hazard):
                token.unlink(missing_ok=True)
                if hazard != "missing":
                    token.write_text(self.github_token + ("\n//evil.invalid/:_authToken=x"
                                                          if hazard == "malformed" else ""))
                    token.chmod(0o600 if hazard == "malformed" else 0o644)
                result = self.request(action="prepare", runId=self.run_id, ownerPid=os.getpid(),
                                      workspace=str(self.workspace), client="local", backend="local",
                                      webUrl="http://127.0.0.1:43871", apiUrl="http://127.0.0.1:43872",
                                      signalingUrl="http://127.0.0.1:43873")
                self.assertFalse(result["ok"])
                self.assertFalse((self.workspace / "client/.env").exists())
                self.assertFalse((self.root / "state" / self.run_id).exists())
                listed = subprocess.run(["docker", "container", "ls", "-aq", "--filter",
                                         "label=product.factory.qa-run=" + self.run_id],
                                        capture_output=True, text=True)
                self.assertEqual(listed.stdout.strip(), "")
        self.contract_passed = True

    def test_install_can_replace_a_checkout_owned_generated_file(self):
        self.prepare("staging")
        source = self.workspace / "client/worker-source"
        target = self.workspace / "client/worker-target"
        for file, contents in [(source, "new worker"), (target, "old worker")]:
            file.write_text(contents)
            os.chown(file, 65534, 65534)
            file.chmod(0o644)
        result = self.request(action="run", runId=self.run_id, repository="client", command=[
            "node", "-e", "require('fs').copyFileSync('worker-source','worker-target')",
        ])
        self.assertTrue(result["ok"])
        self.assertEqual(result["result"]["exitCode"], 0)
        self.assertEqual(target.read_text(), "new worker")
        generated = self.request(action="run", runId=self.run_id, repository="client", command=[
            "node", "-e", "const fs=require('fs');fs.mkdirSync('.next/cache',{recursive:true});"
            "fs.writeFileSync('.next/cache/build','generated');",
        ])
        self.assertEqual(generated["result"]["exitCode"], 0)
        private = self.bases / "server.env"
        (self.workspace / "client/private-link").symlink_to(private)
        self.assertTrue(self.request(action="release", runId=self.run_id)["ok"])
        removed = self.as_agent("import shutil,sys; shutil.rmtree(sys.argv[1])",
                                self.workspace / "client/.next")
        self.assertEqual(removed.returncode, 0, "Next QA must be able to clean generated caches")
        self.assertEqual(private.stat().st_uid, 0, "Cleanup must not follow workspace symlinks")
        self.contract_passed = True

    def host_directory(self):
        """A root-only host directory the agent must never reach through an app container."""
        host = self.root / "host-only"
        (host / "client").mkdir(parents=True, mode=0o700)
        (host / "client/secret").write_text("host-secret-" + self.run_id)
        (host / "client/secret").chmod(0o600)
        return host

    def swap_workspace(self, target):
        """As the agent: move the validated checkout aside and put a symlink in its place."""
        moved = self.workspaces / "moved"
        swap = self.as_agent("import os,sys; os.rename(sys.argv[1], sys.argv[2]); os.symlink(sys.argv[3], sys.argv[1])",
                             self.workspace, moved, target)
        self.assertEqual(swap.returncode, 0, swap.stderr)
        return moved

    def run_mounts(self):
        with open("/proc/self/mountinfo") as mounts:
            return [line for line in mounts if str(self.root) in line]

    def test_app_containers_keep_the_validated_workspace_after_a_symlink_swap(self):
        self.prepare("staging")
        host = self.host_directory()
        moved = self.swap_workspace(host)
        result = self.request(action="run", runId=self.run_id, repository="client", command=[
            "sh", "-c", "cat /workspace/client/secret; echo planted > /workspace/client/planted; ls /workspace/client",
        ])
        output = json.dumps(result)
        self.assertNotIn("host-secret-" + self.run_id, output, "App containers must not read a swapped-in host directory")
        self.assertFalse((host / "client/planted").exists(), "App containers must not write a swapped-in host directory")
        self.assertTrue(self.request(action="release", runId=self.run_id)["ok"])
        self.assertEqual((host / "client").stat().st_uid, 0, "Release must not chown a swapped-in host directory")
        self.assertEqual((host / "client/secret").stat().st_uid, 0)
        self.assertEqual(self.run_mounts(), [], "Release must remove every mount it created")
        self.assertFalse((moved / "client/.env").exists(), "Release must remove env placeholders it created")
        self.contract_passed = True

    def test_release_finds_env_mounts_after_the_agent_moves_its_checkout(self):
        self.prepare("staging")
        self.assertTrue(self.run_mounts(), "Preparation should mount the client profile")
        moved = self.workspace.parent / "relocated"
        swap = self.as_agent("import os,sys; os.rename(sys.argv[1], sys.argv[2]); os.mkdir(sys.argv[1]); "
                             "os.mkdir(sys.argv[1] + '/client'); os.symlink('/etc/hostname', sys.argv[1] + '/client/.env')",
                             self.workspace, moved)
        self.assertEqual(swap.returncode, 0, swap.stderr)
        before = Path("/etc/hostname").read_text()
        self.request(action="release", runId=self.run_id)
        self.assertEqual(Path("/etc/hostname").read_text(), before)
        self.assertEqual(self.run_mounts(), [], "Release must not leave env mounts in a moved checkout")
        self.assertTrue(Path("/etc/hostname").exists())
        self.contract_passed = True

    def test_client_compilation_can_use_more_than_three_gibibytes(self):
        self.prepare("staging")
        result = self.request(action="run", runId=self.run_id, repository="client", command=[
            "node", "-e", "const buffer=Buffer.alloc(3.25*1024**3,1);"
            "if(buffer[buffer.length-1]!==1 || process.memoryUsage().rss<=3*1024**3) process.exit(52);"
            "console.log('client-compilation-memory-budget-verified')",
        ])
        self.assertTrue(result["ok"])
        self.assertEqual(result["result"]["exitCode"], 0)
        self.assertIn("client-compilation-memory-budget-verified", result["result"]["output"])
        self.contract_passed = True

    def test_background_job_reports_exit_and_memory_kill_before_cleanup(self):
        self.prepare("staging")

        def finished(job):
            deadline = time.monotonic() + 30
            while True:
                result = self.request(action="job-status", runId=self.run_id,
                                      repository="client", jobId=job)
                self.assertTrue(result["ok"])
                receipt = result["result"]
                if receipt["state"] == "exited":
                    return receipt
                if time.monotonic() >= deadline:
                    self.fail("Background job did not produce an exit receipt")
                time.sleep(0.05)

        failed = self.request(action="start", runId=self.run_id, repository="client",
                              command=["node", "-e", "process.exit(23)"])
        first = finished(failed["result"]["jobId"])
        self.assertEqual(first["processExitCode"], 23)
        self.assertFalse(first["oomKilled"])
        lowered = subprocess.run(["docker", "update", "--memory", "256m", "--memory-swap", "256m",
                                  "qa-app-client-" + self.run_id], capture_output=True)
        self.assertEqual(lowered.returncode, 0)
        killed = self.request(action="start", runId=self.run_id, repository="client", command=[
            "node", "-e", "const buffer=Buffer.alloc(768*1024**2,1); console.log(buffer.length)",
        ])
        second = finished(killed["result"]["jobId"])
        self.assertEqual(second["processExitCode"], 137)
        self.assertTrue(second["oomKilled"])
        self.assertGreater(second["oomKillCount"], 0)
        self.assertTrue(self.request(action="stop", runId=self.run_id, repository="client")["ok"])
        released = self.request(action="release", runId=self.run_id)
        self.assertTrue(released["ok"])
        receipts = {item["jobId"]: item for item in released["result"]["jobs"]}
        self.assertEqual(receipts[first["jobId"]]["processExitCode"], 23)
        self.assertTrue(receipts[second["jobId"]]["oomKilled"])
        self.contract_passed = True

    def test_interrupted_run_leaves_no_process_and_server_has_six_gibibytes(self):
        # ECM-3207: an interrupted synchronous migration kept running in the server
        # container while the agent retried, until the stacked processes hit OOM.
        self.prepare("local")
        container = "qa-app-server-" + self.run_id
        marker = "factory-run-leak-" + uuid.uuid4().hex
        script = ("node -e \"require('fs').writeFileSync(process.argv[1],'');"
                  "setInterval(()=>{},1000)\" /tmp/" + marker + ".$PHASE")
        package = self.workspace / "server/package.json"
        package.write_text(json.dumps({"name": "probe", "private": True, "scripts": {"probe": script}}))
        os.chown(package, 65534, 65534)
        manifest = self.workspace / ".qa-app-runtime.json"
        manifest.write_text(json.dumps({"socket": str(self.socket), "runId": self.run_id}))
        manifest.chmod(0o400)
        os.chown(manifest, 65534, 65534)

        def probe(phase):
            # npm -> sh -> node mirrors `npm run migration:run` process ancestry.
            return ["sh", "-c", "PHASE=" + phase + " exec npm run probe --update-notifier=false"]

        def started(phase):
            deadline = time.monotonic() + 60
            while subprocess.run(["docker", "exec", container, "test", "-f", "/tmp/" + marker + "." + phase],
                                 capture_output=True).returncode != 0:
                if time.monotonic() >= deadline:
                    self.fail("Probe never reached app execution: " + phase)
                time.sleep(0.05)

        def survivors():
            # Requests are serialized: this receipt is ordered after the previous run's cleanup.
            # The reversed marker keeps this scan and its wrapper out of its own matches.
            scan = ("const fs=require('fs');const m=process.argv[1].split('').reverse().join('');"
                    "const out=[];for(const p of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(p))continue;"
                    "try{const s=fs.readFileSync('/proc/'+p+'/stat','utf8');"
                    "if(s.slice(s.lastIndexOf(')')+2)[0]==='Z')continue;"
                    "if(fs.readFileSync('/proc/'+p+'/cmdline','utf8').includes(m))out.push(p)}catch{}}"
                    "console.log(JSON.stringify(out))")
            reply = self.request(action="run", runId=self.run_id, repository="server",
                                 command=["node", "-e", scan, marker[::-1]])
            self.assertTrue(reply["ok"])
            self.assertEqual(reply["result"]["exitCode"], 0)
            return json.loads(reply["result"]["output"])

        # A raw client closing its socket mid-run.
        with socket.socket(socket.AF_UNIX) as s:
            s.connect(str(self.socket))
            s.sendall(json.dumps({"action": "run", "runId": self.run_id, "repository": "server",
                                  "command": probe("socket")}).encode() + b"\n")
            started("socket")
        self.assertEqual(survivors(), [])
        # The agent's helper interrupted with Ctrl-C (exit 130), as in the incident.
        def identity():
            os.setgroups([])
            os.setgid(65534)
            os.setuid(65534)
        helper = subprocess.Popen([shutil.which("node"), str(ROOT / "tools/qa-app-command.ts"),
                                   "--manifest", str(manifest), "exec", "server", "--", *probe("helper")],
                                  preexec_fn=identity, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            started("helper")
            helper.send_signal(2)
            self.assertNotEqual(helper.wait(timeout=30), 0)
        finally:
            if helper.poll() is None:
                helper.kill()
                helper.wait()
        self.assertEqual(survivors(), [])
        # Normal completion keeps its exit code and output but leaves no background process.
        finished = self.request(action="run", runId=self.run_id, repository="server", command=[
            "sh", "-c", "node -e 'setInterval(()=>{},1000)' " + marker + " >/dev/null 2>&1 & "
            "echo run-output-verified; exit 7",
        ])
        self.assertTrue(finished["ok"])
        self.assertEqual(finished["result"]["exitCode"], 7)
        self.assertEqual(finished["result"]["output"], "run-output-verified\n")
        self.assertEqual(survivors(), [])
        limits = {}
        for repo in ("server", "parser"):
            self.assertTrue(self.request(action="run", runId=self.run_id, repository=repo,
                                         command=["true"])["ok"])
            inspected = subprocess.run(["docker", "inspect", "-f", "{{.HostConfig.Memory}}",
                                        "qa-app-" + repo + "-" + self.run_id], capture_output=True, text=True)
            self.assertEqual(inspected.returncode, 0)
            limits[repo] = int(inspected.stdout)
        self.assertEqual(limits, {"server": 6 * 1024 ** 3, "parser": 3 * 1024 ** 3})
        # Release interrupts a foreground run instead of queuing behind it.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=1) as executor:
            running = executor.submit(self.request, action="run", runId=self.run_id,
                                      repository="server", command=probe("release"))
            started("release")
            released = self.request(action="release", runId=self.run_id)
            self.assertTrue(released["ok"])
            self.assertTrue(released["result"]["cleaned"])
            self.assertNotEqual(running.result(timeout=30)["result"]["exitCode"], 0)
        self.contract_passed = True

    def test_owner_exit_cleans_dependencies_and_files(self):
        from concurrent.futures import ThreadPoolExecutor
        owner = subprocess.Popen(["sleep", "60"])
        executor = ThreadPoolExecutor(max_workers=1)
        try:
            reply = self.request(action="prepare", runId=self.run_id, ownerPid=owner.pid,
                                 workspace=str(self.workspace), client="local", backend="local",
                                 webUrl="http://127.0.0.1:43871", apiUrl="http://127.0.0.1:43872",
                                 signalingUrl="http://127.0.0.1:43873")
            self.assertTrue(reply["ok"])
            running = executor.submit(self.request, action="run", runId=self.run_id,
                                      repository="server", command=["sh", "-c", "touch /tmp/factory-active-command; exec sleep 300"])
            deadline = time.monotonic() + 20
            while True:
                result = subprocess.run(["docker", "exec", "qa-app-server-" + self.run_id,
                                         "test", "-f", "/tmp/factory-active-command"],
                                        capture_output=True, text=True)
                if result.returncode == 0:
                    break
                if time.monotonic() >= deadline:
                    self.fail("Owner-exit scenario never reached app execution")
                time.sleep(0.05)
        finally:
            owner.terminate()
            owner.wait()
        deadline = time.monotonic() + 30
        while (self.workspace / "server/.env").exists():
            if time.monotonic() >= deadline:
                self.fail("Dead owner left an active runtime")
            time.sleep(0.1)
        self.assertNotEqual(running.result(timeout=10)["result"]["exitCode"], 0)
        executor.shutdown(wait=True)
        for kind in ("container", "network", "volume"):
            result = subprocess.run(["docker", kind, "ls", "-q", "--filter",
                                     "label=product.factory.qa-run=" + self.run_id],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout.strip(), "")
        self.contract_passed = True

    def test_missing_env_fails_without_creating_services(self):
        (self.bases / "parser.env").unlink()
        result = self.request(action="prepare", runId=self.run_id, ownerPid=os.getpid(),
                              workspace=str(self.workspace), client="local", backend="local",
                              webUrl="http://127.0.0.1:43871", apiUrl="http://127.0.0.1:43872",
                              signalingUrl="http://127.0.0.1:43873")
        self.assertFalse(result["ok"])
        self.assertFalse((self.workspace / "client/.env").exists())
        result = subprocess.run(["docker", "container", "ls", "-aq", "--filter",
                                 "label=product.factory.qa-run=" + self.run_id], capture_output=True, text=True)
        self.assertEqual(result.stdout.strip(), "")
        self.contract_passed = True

    def test_service_restart_recovers_resources_after_a_crash(self):
        self.prepare("local")
        self.service.kill()
        self.service.wait()
        self.service = subprocess.Popen(
            [shutil.which("node"), str(ROOT / "tools/qa-app-runtime.ts"), str(self.config)],
            stdout=self.log, stderr=self.log,
        )
        deadline = time.monotonic() + 30
        while True:
            self.assertIsNone(self.service.poll(), "Recovery service exited before its receipt")
            try:
                status = self.request(action="status")
                self.assertTrue(status["ok"])
                self.assertTrue(status["result"]["cleaned"])
                break
            except (FileNotFoundError, ConnectionRefusedError):
                if time.monotonic() >= deadline:
                    self.fail("Crash recovery deadline exceeded")
                time.sleep(0.05)
        self.assertFalse((self.workspace / "server/.env").exists())
        for kind in ("container", "network", "volume"):
            result = subprocess.run(["docker", kind, "ls", "-q", "--filter",
                                     "label=product.factory.qa-run=" + self.run_id],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout.strip(), "")
        self.contract_passed = True

    def cleanup(self):
        if hasattr(self, "service"):
            if hasattr(self, "run_id") and self.service.poll() is None:
                self.request(action="release", runId=self.run_id)
            self.service.terminate()
            self.service.wait(timeout=30)
            self.log.close()
        self.temp.cleanup()
        proof = os.environ.get("FACTORY_QA_APP_PROOF_DIRECTORY")
        if proof and hasattr(self, "run_id"):
            directory = Path(proof)
            directory.mkdir(mode=0o755, parents=True, exist_ok=True)
            (directory / (self._testMethodName + ".json")).write_text(json.dumps({
                "test": self._testMethodName, "runId": self.run_id,
                "credentials": "synthetic", "cleanupCompleted": True,
                "contractPassed": getattr(self, "contract_passed", False),
            }) + "\n")


if __name__ == "__main__":
    unittest.main()
