# Corpus dev tasks. `make dev` sets everything up (deps, .env, Postgres, migrations) and starts
# web + collab + worker. Postgres is bundled (scripts/postgres.mjs, data in .corpus/postgres), so no
# Docker is needed. `CORPUS_DB=docker make dev` runs the old Docker Postgres + Mailpit instead.

SHELL := /bin/bash
.DEFAULT_GOAL := help

CORPUS_DB ?= embedded
export CORPUS_DB

PACKAGE_JSONS := package.json $(wildcard apps/*/package.json packages/*/package.json)
INSTALLED := node_modules/.modules.yaml

.PHONY: help dev conductor setup tools install env models services mail migrate stop down db-reset studio \
	check lint test build format clean \
	deploy-build deploy-up deploy-logs deploy-down

help: ## Show targets
	@grep -hE '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'

dev: setup ## Install, configure, start services, migrate, run all apps
	@echo ""
	@echo "  Corpus is starting: open http://localhost:2222/workbench"
	@echo "  The first time, Workbench walks you through installing and signing in to an AI agent."
	@echo ""
	pnpm dev

setup: tools install env models services migrate ## Everything `dev` needs, without starting the apps

tools: ## Verify node/pnpm (and docker with CORPUS_DB=docker; enables pnpm via corepack if missing)
	@command -v node >/dev/null || { echo "Node.js 22.5+ is required: https://nodejs.org"; exit 1; }
	@# 22.5 is the first release with node:sqlite (Workbench repo index and project memory).
	@node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 5) ? 0 : 1)' || \
		{ echo "Node.js 22.5+ is required (found $$(node -v))"; exit 1; }
	@command -v pnpm >/dev/null || { echo "Enabling pnpm via corepack…"; corepack enable; }
ifeq ($(CORPUS_DB),docker)
	@command -v docker >/dev/null || { echo "CORPUS_DB=docker needs Docker: https://docs.docker.com/get-docker/"; exit 1; }
	@docker info >/dev/null 2>&1 || { echo "Docker isn't running — start it and retry."; exit 1; }
endif

install: $(INSTALLED) ## Install dependencies (only when lockfile/package.json changed)

$(INSTALLED): pnpm-lock.yaml $(PACKAGE_JSONS)
	pnpm install
	@touch $@

env: $(INSTALLED) ## Create .env with generated secrets (never overwrites existing values)
	@node scripts/setup-env.mjs

models: ## Download the speech model for note dictation (skips if present)
	@node scripts/fetch-asr-model.mjs

services: env ## Start Postgres and wait until it answers (first run copies data out of Docker)
ifeq ($(CORPUS_DB),docker)
	docker compose up -d --wait
else
	@node scripts/postgres.mjs start
endif

mail: ## Start Mailpit (dev email inbox at http://localhost:8025; needs Docker)
	docker compose up -d --wait mailpit

migrate: services ## Apply database migrations
	pnpm db:migrate

stop: ## Stop Postgres (keeps data)
ifeq ($(CORPUS_DB),docker)
	docker compose stop
else
	@node scripts/postgres.mjs stop
endif

down: ## Remove Docker containers (keeps the database volume)
	docker compose down

db-reset: ## DESTRUCTIVE: wipe the database and re-migrate (.corpus/backups and Docker's volume stay)
	@read -p "Delete ALL local Corpus data? [y/N] " ok && [ "$$ok" = y ]
ifeq ($(CORPUS_DB),docker)
	docker compose down -v
else
	node scripts/postgres.mjs stop
	rm -rf .corpus/postgres
endif
	$(MAKE) migrate

studio: services ## Open Drizzle Studio
	pnpm db:studio

check: $(INSTALLED) ## Typecheck all packages
	pnpm check

lint: $(INSTALLED) ## Lint + format check
	pnpm lint
	pnpm format:check

test: $(INSTALLED) ## Unit tests
	pnpm test

build: $(INSTALLED) ## Production build
	pnpm build

format: $(INSTALLED) ## Format everything
	pnpm format

clean: ## Remove node_modules and build output
	rm -rf node_modules apps/*/node_modules packages/*/node_modules \
		apps/web/.svelte-kit apps/web/build apps/*/dist
	rm -rf apps/admin/.svelte-kit apps/admin/build

# ── Docker deployment (deploy/compose.yml, project "corpus-deploy"). Separate from the dev
# services above: these never stop or reuse the dev Postgres. Needs deploy/.env.
DEPLOY := docker compose -f deploy/compose.yml --env-file deploy/.env

deploy/.env:
	@echo "Create deploy/.env first: cp deploy/.env.example deploy/.env (then set the secrets)"; exit 1

deploy-build: deploy/.env ## Build the Corpus image
	$(DEPLOY) build

deploy-up: deploy/.env ## Build + start the full Docker stack (migrates first)
	$(DEPLOY) up -d --build

deploy-logs: deploy/.env ## Follow logs of the Docker stack
	$(DEPLOY) logs -f --tail=100

deploy-down: deploy/.env ## Stop the Docker stack (keeps its volumes)
	$(DEPLOY) down
