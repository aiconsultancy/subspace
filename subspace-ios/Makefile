.DEFAULT_GOAL := help
.PHONY: help project build test smoke lint-checks check clean
help:
	@printf '%s\n' 'project      Generate Subspace.xcodeproj' 'build        Build for iOS Simulator' 'test         Run Unit test tier' 'smoke        Run Smoke UI test tier' 'lint-checks  Run layout, link and script checks' 'check        Run lint checks and build' 'clean        Remove generated outputs'
XCODEBUILD = xcodebuild -project Subspace.xcodeproj -scheme Subspace -derivedDataPath DerivedData CODE_SIGNING_ALLOWED=NO

project:
	@./scripts/ensure-project.sh
build: project
	$(XCODEBUILD) -destination 'generic/platform=iOS Simulator' build

test: project
	$(XCODEBUILD) -destination "$$(./scripts/simulator-destination.sh)" -testPlan Unit test
smoke: project
	$(XCODEBUILD) -destination "$$(./scripts/simulator-destination.sh)" -testPlan Smoke test
lint-checks:
	@python3 scripts/check-layout.py
	@python3 scripts/check-doc-links.py
	@python3 scripts/test_checks.py
check: lint-checks
	@$(MAKE) build
clean:
	rm -rf Subspace.xcodeproj DerivedData build .tuist-cache
