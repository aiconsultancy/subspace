# Forwards to the mise tasks in mise.toml. `make` lists them.

.DEFAULT_GOAL := help
TASKS := deps dev dev\:mock build test e2e api-types format fmt-check oxlint lint typecheck check

.PHONY: help deps dev dev\:mock build test e2e api-types format fmt-check oxlint lint typecheck check

help: ## List the tasks
	@mise tasks ls

$(TASKS):
	mise run $@
