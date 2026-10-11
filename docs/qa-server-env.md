# Private QA server environment

The owner maintains a second staging/test `.env` for local QA. The Factory only
copies it from its private credential bucket onto the QA host. This change does
not launch a backend or provide its environment to an agent.

## Publish from the Mac

Save the file outside any Git checkout, workspace or evidence directory, with
mode `0600`. Do not paste its contents into chat or commands. Use the existing
credential publisher with an explicit private file path:

```sh
python3 tools/factory_credentials.py publish \
  --account-id 123456789012 --region us-east-2 --profile product \
  --object qa-env/server.env --source /absolute/private/path/server.env
```

The payload must be nonempty UTF-8, at most 128 KiB, with no NUL bytes. It is
preserved verbatim, never evaluated as shell code. Application dotenv validation
belongs to the backend. Use staging/test credentials and update this object when
the QA configuration changes. Terraform manages permissions, never secret values.

## Download onto the worker

Install the credential tool in a root-managed directory using the normal host
preparation process. The standalone command downloads only the QA env; it does
not refresh Codex/GitHub/TLS credentials or restart services:

```sh
sudo /usr/bin/python3 -I /opt/product-factory-qa/credentials/factory_credentials.py \
  download-qa-env --account-id 123456789012 --region us-east-2
```

It installs `/etc/factory-private/qa-env/server.env` as `root:root` mode `0600`,
inside a `root:root` mode `0700` directory. Existing files are atomically replaced
only after download and validation succeed. Symlinks, hardlinks and exposed or
writable destination paths are refused. A failed fetch preserves the previous
file; it does not silently use a previous file as a successful fresh download.
Do not change the env while an application using it is running.

For one download per worker boot, add `--download-qa-server-env` to the normal
`install-qa-worker-service.py` invocation **on a verified idle worker**, after
publishing the object and applying its IAM permission. The stored configuration
uses `qa_server_env_download: true`. Existing installations default to disabled.
An opted-in startup fails before attempting a lease if the object is missing or
invalid. Never restart an active lease to refresh this file.

## Access boundary

The file stays outside source, agent workspaces and evidence. Its contents are
not merged into `runtime.env`, `runtime.json`, Codex prompts or child-process
environments. Only root can read the local file; a later trusted application
launcher must deliberately consume it. Root administrators remain trusted.

The worker role receives `s3:GetObject` for this exact key. The coordinator is
explicitly denied the entire `qa-env/*` prefix, and runtime roles cannot publish
or delete objects. **This is local-file protection, not complete agent isolation:**
the native agent currently shares the worker Unix identity and EC2 role with the
Factory supervisor. Its network-enabled shell could obtain role credentials
through IMDS and fetch the object again. Do not claim the S3 copy is inaccessible
to agents. A hard boundary requires separating agent and supervisor privileges,
including AWS access, before exposing sensitive production credentials.

Verification uses synthetic payloads and actual Linux file permissions:

```sh
sudo python3 -B -m unittest discover -s tools -p test_qa_env.py
```

The tests verify nonroot read denial, byte-preserving replacement, fail-closed
downloads, redirect/exposure refusal and payload-free receipts. AWS is simulated;
this does not prove that a particular live S3 object has been published.
