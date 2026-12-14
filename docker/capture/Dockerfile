FROM ai-design-harness-gallery:st011
USER root
WORKDIR /opt/capture
COPY package.json pnpm-lock.yaml ./
RUN npm exec --yes --package=pnpm@9.15.9 -- pnpm install --frozen-lockfile --ignore-scripts --store-dir=/tmp/store \
    && PLAYWRIGHT_BROWSERS_PATH=0 node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /tmp/store /tmp/.npm /root/.npm
COPY run.mjs ./
WORKDIR /opt/gallery/app
USER 10001:10001
