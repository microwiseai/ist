# itda e2e against the PUBLISHED packages, in a throwaway container.
#
# The image carries NO registry token: nothing is installed at build time. The token is passed
# only on stdin to `docker run -i` and read by entry.sh inside the (--rm, --init) container.
# run.sh checks `docker history` / image config for the token after the build.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      tmux procps psmisc ca-certificates bash coreutils \
    && rm -rf /var/lib/apt/lists/*
# Compiled e2e (harness + scenarios): node builtins only, no token, no install.
COPY e2e/ /opt/itda-e2e/
COPY entry.sh /usr/local/bin/itda-e2e-entry.sh
RUN chmod +x /usr/local/bin/itda-e2e-entry.sh
ENTRYPOINT ["bash", "/usr/local/bin/itda-e2e-entry.sh"]
