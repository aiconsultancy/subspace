.DEFAULT_GOAL := help
.PHONY: help core core-test project build test smoke lint-checks check clean
help:
	@printf '%s\n' 'core         Build the Rust XCFramework and Swift bindings' 'project      Generate Subspace.xcodeproj' 'build        Build for iOS Simulator' 'test         Run Unit test tier' 'smoke        Run Smoke UI test tier' 'lint-checks  Run layout, link and script checks' 'check        Run lint checks and build' 'clean        Remove generated outputs'
XCODEBUILD = xcodebuild -project Subspace.xcodeproj -scheme Subspace -derivedDataPath DerivedData CODE_SIGNING_ALLOWED=NO ARCHS=arm64

core:
	rm -f Generated/.core-stamp
	mise exec -- bash "$(CURDIR)/scripts/build-core.sh"
	@python3 scripts/core-stamp.py write
core-test:
	mise exec -- cargo test --locked --manifest-path core/Cargo.toml
	mise exec -- cargo clippy --locked --manifest-path core/Cargo.toml -- -D warnings
	mise exec -- cargo fmt --manifest-path core/Cargo.toml -- --check
project:
	@python3 scripts/core-stamp.py check
	mise exec -- tuist generate --no-open
build: project
	$(XCODEBUILD) -destination 'generic/platform=iOS Simulator' build

test: project
	dest=$$(python3 scripts/simulator-destination.py) && $(XCODEBUILD) -destination "$$dest" -testPlan Unit test
smoke: project
	dest=$$(python3 scripts/simulator-destination.py) && $(XCODEBUILD) -destination "$$dest" -testPlan Smoke test
lint-checks:
	@python3 scripts/check-layout.py
	@python3 scripts/check-doc-links.py
	@python3 scripts/test_checks.py
check: lint-checks core-test
	@python3 scripts/core-stamp.py check
	@$(MAKE) build
clean:
	rm -rf Subspace.xcodeproj DerivedData build .tuist-cache Generated core/target
