.DEFAULT_GOAL := help
.PHONY: help core core-test core-tear project build build-tests test-built build-device test smoke acceptance capture doc-links lint-checks check clean
help:
	@printf '%s\n' 'core         Build the Rust XCFramework and Swift bindings' 'core-tear    Run the Tear model tests on the mobile core' 'project      Build the core and generate Subspace.xcodeproj' 'build        Build for iOS Simulator' 'build-tests  Build the app and test bundles once for iOS Simulator' 'test-built   Run PLAN=<plan> from build-tests (TESTS, SKIP_TESTS, RETRY=1)' 'build-device Build for a generic iOS device' 'test         Run Unit test tier' 'smoke        Run Smoke UI test tier' 'acceptance   Run Acceptance UI test tier' 'capture      Capture iPhone and iPad screenshots (OUT=<dir>)' 'doc-links    Check the links in the documentation' 'lint-checks  Run layout, link and script checks' 'check        Run lint checks and build' 'clean        Remove generated outputs'
XCODEBUILD = xcodebuild -project Subspace.xcodeproj -scheme Subspace -derivedDataPath DerivedData ARCHS=arm64
# Ad hoc signing gives the simulator app a code identity, so its Keychain
# works and the live app can read secure storage. Device builds stay unsigned,
# as before, and are out of scope for this setting.
SIMULATOR_SIGNING = CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES
override OUT := $(value OUT)
override ONLY := $(value ONLY)
override APPEARANCE := $(value APPEARANCE)
# SKIP_CORE=1 uses the Generated/ XCFramework as it is, as CI does after
# restoring it from its cache.
PROJECT_DEPS := $(if $(SKIP_CORE),,core)
DESTINATION = dest=$$(python3 scripts/simulator-destination.py)
TEST_FILTERS = $(addprefix -only-testing:,$(TESTS)) $(addprefix -skip-testing:,$(SKIP_TESTS)) $(if $(RETRY),-retry-tests-on-failure -test-iterations 3)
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
	# Tear parses --host as a command line. Keep paths with spaces out of it.
	cd "$${CARGO_TARGET_DIR:-core/target}/debug/examples" && \
	for host in $(TEAR_HOSTS); do "$(abspath $(TEAR))" test --host "./$$host" $(TEAR_FLAGS) || exit $$?; done
project: $(PROJECT_DEPS)
	mise exec -- tuist generate --no-open
build: project
	$(XCODEBUILD) $(SIMULATOR_SIGNING) -destination 'generic/platform=iOS Simulator' build
# One build serves every test plan; test-built then runs a plan without
# building again.
build-tests: project
	$(XCODEBUILD) $(SIMULATOR_SIGNING) -destination 'generic/platform=iOS Simulator' build-for-testing
test-built:
	@test -n "$(PLAN)" || { echo 'PLAN must name a test plan, for example PLAN=Unit.' >&2; exit 2; }
	$(DESTINATION) && $(XCODEBUILD) $(SIMULATOR_SIGNING) -destination "$$dest" -testPlan $(PLAN) $(TEST_FILTERS) test-without-building
build-device: project
	$(XCODEBUILD) CODE_SIGNING_ALLOWED=NO -destination 'generic/platform=iOS' build

test: build-tests
	@$(MAKE) --no-print-directory test-built PLAN=Unit
smoke: build-tests
	@$(MAKE) --no-print-directory test-built PLAN=Smoke
capture: export OUT := $(value OUT)
capture: export ONLY := $(value ONLY)
capture: export APPEARANCE := $(value APPEARANCE)
capture: project
	mise exec -- python3 scripts/capture.py
acceptance: build-tests
	@$(MAKE) --no-print-directory test-built PLAN=Acceptance
doc-links:
	@python3 scripts/check-doc-links.py
lint-checks:
	@python3 scripts/check-layout.py
	@$(MAKE) --no-print-directory doc-links
	@python3 scripts/test_checks.py
	@python3 ../scripts/test-check-push-inputs.py
check: lint-checks core-test build
clean:
	rm -rf Subspace.xcodeproj DerivedData build .tuist-cache Generated core/target
