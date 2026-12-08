.DEFAULT_GOAL := help
SIMULATOR ?= iPhone 17 Pro
.PHONY: help project build test check clean
help:
	@printf '%s\n' 'project  Generate Subspace.xcodeproj' 'build    Build for iOS Simulator' 'test     Run Unit test tier' 'check    Run layout, docs and build checks' 'clean    Remove generated outputs'
project:
	@./scripts/ensure-project.sh
build: project
	xcodebuild -project Subspace.xcodeproj -scheme Subspace -destination 'platform=iOS Simulator,name=$(SIMULATOR)' -derivedDataPath DerivedData CODE_SIGNING_ALLOWED=NO build

test: project
	xcodebuild -project Subspace.xcodeproj -scheme Subspace -destination 'platform=iOS Simulator,name=$(SIMULATOR)' -derivedDataPath DerivedData -only-testing:SubspaceTests CODE_SIGNING_ALLOWED=NO test
check:
	@python3 scripts/check-layout.py
	@python3 scripts/check-doc-links.py
	@$(MAKE) build
clean:
	rm -rf Subspace.xcodeproj DerivedData build .tuist-cache
