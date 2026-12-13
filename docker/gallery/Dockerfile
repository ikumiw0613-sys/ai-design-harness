FROM node:24-bookworm-slim

WORKDIR /opt/gallery
COPY package.json pnpm-lock.yaml ./

RUN npm exec --yes --package=pnpm@9.15.9 -- \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir=/tmp/pnpm-store \
    && rm -rf /tmp/pnpm-store /root/.npm

WORKDIR /opt/gallery/app
ENV HOME=/tmp CI=1
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/node"]
CMD ["--version"]
