# The backup service's image (docker-compose.yml): postgres:18, whose pg_dump
# matches the server, plus curl for the Healthchecks.io ping after each backup
# (scripts/pg_backup.sh). postgres:18 has neither curl nor wget.
FROM postgres:18

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*
