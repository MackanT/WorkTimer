FROM ghcr.io/astral-sh/uv:python3.11-bookworm-slim

WORKDIR /app

# set desired timezone
ENV TZ=Europe/Stockholm

# Inside the container the app must bind all interfaces for the port mapping
# to work — reachability from outside the HOST is governed by the compose
# port mapping, not this. (The bare-metal default is 127.0.0.1.)
ENV HOST=0.0.0.0
# Lets the app detect it runs in Docker (update instructions differ).
ENV WORKTIMER_DOCKER=1

# install tzdata and configure timezone non-interactively
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y tzdata \
 && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
 && echo $TZ > /etc/timezone \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# The user the app runs as (USER below). uid/gid 1000: the server's data-pg/,
# mounted at /app/data, is owned by 1000:1000 to match (docs/staging.md).
RUN groupadd --gid 1000 worktimer \
 && useradd --uid 1000 --gid worktimer --create-home --shell /usr/sbin/nologin worktimer

# Install dependencies, as root. Each step hands what it wrote to the app's
# user in the same layer: a chown in a later layer would copy the whole .venv
# into that layer again.
RUN --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=uv.lock,target=uv.lock \
    --mount=type=bind,source=pyproject.toml,target=pyproject.toml \
    uv sync --locked --no-install-project \
 && chown -R worktimer:worktimer /app/.venv

ADD --chown=worktimer:worktimer . /app

# -h: .venv/bin/python is a link to the system Python, which stays root's.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked \
 && find /app \( ! -user worktimer -o ! -group worktimer \) -exec chown -h worktimer:worktimer {} +

USER worktimer

EXPOSE 8080

# --no-sync: start-up runs the environment built above as it is, and never
# tries to sync it again.
ENTRYPOINT ["uv", "run", "--no-sync", "-m", "main"]
