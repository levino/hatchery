FROM node:24-slim
# hatchery-compute: ssh to worker machines, git for resize/rescue transfers.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-client git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src/ src/
CMD ["node", "--experimental-strip-types", "src/creds-service.ts"]
