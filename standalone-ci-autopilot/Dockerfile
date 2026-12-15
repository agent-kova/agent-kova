FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
  git ca-certificates curl gh \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ci-autopilot-agent.mjs ./

USER node
CMD ["node", "ci-autopilot-agent.mjs", "--daemon"]
