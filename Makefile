DIST := $(CURDIR)/dist
# Where `make electron` puts its app (tests build elsewhere: make electron OUT=/tmp/x).
OUT ?= $(DIST)

.PHONY: all server app electron ios update test clean

all: server app

# binaryd (TypeScript, official Claude Agent SDK); run with server/bin/binaryd
server:
	cd server && npm install --no-audit --no-fund && npm run build

# dist/Binary.app
app:
	OUT=$(DIST) client/scripts/build-app.sh

# dist/Binary Electron.app, the Electron port (client-electron/), to run next to Binary.app; UNIVERSAL=1 for arm64 + x86_64
electron:
	cd client-electron && npm install --no-audit --no-fund && OUT="$(OUT)" node scripts/package-mac.mjs

# The iOS app, for the simulator (needs Xcode and xcodegen); see the README for devices.
ios:
	client/scripts/build-ios.sh

# Pull and rebuild what changed; restarts binaryd, Binary.app and Binary Electron.app if they run from here.
update:
	scripts/update.sh

test:
	cd server && npm test
	cd client && swift build

clean:
	rm -rf $(DIST) client/.build server/dist client/iOS/build client/iOS/Binary.xcodeproj client-electron/dist
