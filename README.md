# Multi-Project Self-Healing DevOps Platform
Upload apps as ZIPs, deploy each in its own Docker container, monitor and auto-recover them independently.

## Run on Windows (PowerShell)
Requires Node.js 20+ and Docker Desktop (running).
    cd self-healing-pipeline
    npm install
    $env:ADMIN_TOKEN="choose-a-secret"
    npm start
Open http://localhost:3000, go to Settings and enter the token. Then Upload Project, then Deploy.
Run the platform on the host (not inside a container): it needs access to your Docker engine.

## Real vs simulated
Everything under the sidebar is real: real docker build/run/restart/kill. `/demo.html` is the original simulation and is labelled as such.
"Kill container" runs a real `docker kill`; the monitor then detects it and restarts or rolls back.

## Notes
- Containers: 256 MB RAM, 0.5 CPU, 200 pids, all capabilities dropped, no privileged mode, no host mounts.
- Ports 9001-9999 are assigned automatically. Uploads: .zip only, 50 MB max, path traversal and symlinks rejected.
- The original Jenkinsfile, Dockerfile, docker-compose.yml and `/api/webhook/jenkins` are unchanged.
- `npm test` runs the automated tests.
