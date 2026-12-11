.DEFAULT_GOAL := help
.PHONY: help core core-test core-tear project build test smoke acceptance capture lint-checks check clean
help:
	@printf '%s\n' 'core         Build the Rust XCFramework and Swift bindings' 'core-tear    Run the Tear model tests on the mobile core' 'project      Build the core and generate Subspace.xcodeproj' 'build        Build for iOS Simulator' 'test         Run Unit test tier' 'smoke        Run Smoke UI test tier' 'acceptance   Run Acceptance UI test tier' 'capture      Capture iPhone and iPad screenshots (OUT=<dir>)' 'lint-checks  Run layout, link and script checks' 'check        Run lint checks and build' 'clean        Remove generated outputs'
XCODEBUILD = xcodebuild -project Subspace.xcodeproj -scheme Subspace -derivedDataPath DerivedData CODE_SIGNING_ALLOWED=NO ARCHS=arm64
override OUT := $(value OUT)
override ONLY := $(value ONLY)
override APPEARANCE := $(value APPEARANCE)
core:
	mise exec -- bash "$(CURDIR)/scripts/build-core.sh"
core-test:
	mise exec -- cargo test --locked --manifest-path core/Cargo.toml
	mise exec -- cargo clippy --locked --manifest-path core/Cargo.toml -- -D warnings
	mise exec -- cargo fmt --manifest-path core/Cargo.toml -- --check
TEAR_REV := 0ec1fd441f5b0ab795ccaf195c20804da3d31a1a
TEAR := $(CURDIR)/core/target/tear-$(TEAR_REV)/bin/tear
TEAR_HOSTS := tear_channels tear_device_login
TEAR_FLAGS ?= --fixed --seed 1 --runs 50 --max-steps 20
$(TEAR):
	mise exec -- cargo install --locked --git https://github.com/anomalyco/tear --rev $(TEAR_REV) tear-cli --root "$(CURDIR)/core/target/tear-$(TEAR_REV)"
core-tear: $(TEAR)
	mise exec -- cargo build --locked --manifest-path core/Cargo.toml --features tear-faults $(addprefix --example ,$(TEAR_HOSTS))
	for host in $(TEAR_HOSTS); do "$(TEAR)" test --host "core/target/debug/examples/$$host" $(TEAR_FLAGS) || exit $$?; done
project: core
	mise exec -- tuist generate --no-open
build: project
	$(XCODEBUILD) -destination 'generic/platform=iOS Simulator' build

test: project
	dest=$$(python3 scripts/simulator-destination.py) && $(XCODEBUILD) -destination "$$dest" -testPlan Unit test
smoke: project
	dest=$$(python3 scripts/simulator-destination.py) && $(XCODEBUILD) -destination "$$dest" -testPlan Smoke test
capture: export OUT := $(value OUT)
capture: export ONLY := $(value ONLY)
capture: export APPEARANCE := $(value APPEARANCE)
capture: project
	mise exec -- python3 scripts/capture.py
acceptance: project
	dest=$$(python3 scripts/simulator-destination.py) && $(XCODEBUILD) -destination "$$dest" -testPlan Acceptance test
lint-checks:
	@python3 scripts/check-layout.py
	@python3 scripts/check-doc-links.py
	@python3 scripts/test_checks.py
check: lint-checks core-test build
clean:
	rm -rf Subspace.xcodeproj DerivedData build .tuist-cache Generated core/target
