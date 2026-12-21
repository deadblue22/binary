DIST := $(CURDIR)/dist
# Where `make app` puts Binary.app (tests build elsewhere: make app OUT=/tmp/x).
OUT ?= $(DIST)

.PHONY: all server app electron ios update test clean

all: server app

# binaryd (TypeScript, official Claude Agent SDK); run with server/bin/binaryd
server:
	cd server && npm install --no-audit --no-fund && npm run build

# dist/Binary.app, the macOS client (client-electron/); UNIVERSAL=1 for arm64 + x86_64
app:
	cd client-electron && npm install --no-audit --no-fund && OUT="$(OUT)" node scripts/package-mac.mjs

# The old name of `make app`, kept for one release (an older scripts/update.sh calls it).
electron: app

# The iOS app, for the simulator (needs Xcode and xcodegen); see the README for devices.
ios:
	client/scripts/build-ios.sh

# Pull and rebuild what changed; restarts binaryd, and Binary.app if it runs from dist/.
update:
	scripts/update.sh

# Server tests, the macOS client's type check, unit tests and wire check against
# the server's types, and the Swift package the iOS app shares, while there is one.
test:
	cd server && npm test
	cd client-electron && npm install --no-audit --no-fund && npm run typecheck && npm test && npm run check:wire
	if [ -f client/Package.swift ]; then cd client && swift build && swift test; fi

clean:
	rm -rf $(DIST) client/.build server/dist client/iOS/build client/iOS/Binary.xcodeproj client-electron/dist
