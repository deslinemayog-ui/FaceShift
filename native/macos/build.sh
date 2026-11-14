#!/bin/bash
set -euo pipefail

# -----------------------------------------------------------
# build.sh — Generate and build the Decart Camera extension
# -----------------------------------------------------------
# Usage:
#   ./build.sh              # Debug build (default)
#   ./build.sh release      # Release build
#   ./build.sh clean        # Clean build artifacts
# -----------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

CONFIGURATION="${1:-Debug}"

if [[ "$CONFIGURATION" == "clean" ]]; then
    echo "🧹 Cleaning build artifacts..."
    rm -rf build/
    rm -rf DecartCam.xcodeproj
    echo "✅ Clean complete"
    exit 0
fi

if [[ "$CONFIGURATION" == "release" ]]; then
    CONFIGURATION="Release"
fi

BUILD_DIR="$SCRIPT_DIR/build"
DERIVED_DATA="$BUILD_DIR/DerivedData"

echo "🔧 Decart Camera Build Script"
echo "   Configuration: $CONFIGURATION"
echo "   Build dir:     $BUILD_DIR"
echo ""

# -----------------------------------------------------------
# 1. Check for / install xcodegen
# -----------------------------------------------------------
if ! command -v xcodegen &>/dev/null; then
    echo "📦 xcodegen not found. Installing via Homebrew..."
    if ! command -v brew &>/dev/null; then
        echo "❌ Homebrew is not installed. Please install it from https://brew.sh"
        exit 1
    fi
    brew install xcodegen
    echo ""
fi

echo "✅ xcodegen $(xcodegen --version 2>/dev/null || echo '(version unknown)') found"

# -----------------------------------------------------------
# 2. Generate Xcode project from project.yml
# -----------------------------------------------------------
echo ""
echo "📐 Generating Xcode project..."
xcodegen generate --spec project.yml

if [[ ! -d "DecartCam.xcodeproj" ]]; then
    echo "❌ Failed to generate Xcode project"
    exit 1
fi

echo "✅ Xcode project generated"

# -----------------------------------------------------------
# 3. Build the host app (which embeds the extension)
# -----------------------------------------------------------
echo ""
echo "🔨 Building DecartCamHost ($CONFIGURATION)..."

xcodebuild \
    -project DecartCam.xcodeproj \
    -scheme DecartCamHost \
    -configuration "$CONFIGURATION" \
    -derivedDataPath "$DERIVED_DATA" \
    CODE_SIGN_IDENTITY="-" \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGNING_ALLOWED=NO \
    ONLY_ACTIVE_ARCH=YES \
    build 2>&1 | while IFS= read -r line; do
        # Show errors and warnings, suppress verbose output
        if echo "$line" | grep -qE '(error:|warning:|BUILD SUCCEEDED|BUILD FAILED|Linking|Compiling)'; then
            echo "  $line"
        fi
    done

# Check build result
BUILD_EXIT=${PIPESTATUS[0]}
if [[ $BUILD_EXIT -ne 0 ]]; then
    echo ""
    echo "❌ Build failed (exit code $BUILD_EXIT)"
    echo "   Run with full output:"
    echo "   xcodebuild -project DecartCam.xcodeproj -scheme DecartCamHost -configuration $CONFIGURATION -derivedDataPath $DERIVED_DATA build"
    exit 1
fi

# -----------------------------------------------------------
# 4. Locate and report the built products
# -----------------------------------------------------------
HOST_APP=$(find "$DERIVED_DATA" -name "DecartCamHost.app" -type d | head -1)

if [[ -z "$HOST_APP" ]]; then
    echo ""
    echo "⚠️  Build may have succeeded but could not locate DecartCamHost.app"
    echo "   Check: $DERIVED_DATA"
    exit 1
fi

# Copy to build output directory
OUTPUT_DIR="$BUILD_DIR/$CONFIGURATION"
mkdir -p "$OUTPUT_DIR"
rm -rf "$OUTPUT_DIR/DecartCamHost.app"
cp -R "$HOST_APP" "$OUTPUT_DIR/"

echo ""
echo "✅ Build succeeded!"
echo ""
echo "📁 Output:"
echo "   Host App:  $OUTPUT_DIR/DecartCamHost.app"

# Check that the extension is embedded
EXTENSION_PATH="$OUTPUT_DIR/DecartCamHost.app/Contents/Library/SystemExtensions/com.decart.camera.extension.systemextension"
if [[ -d "$EXTENSION_PATH" ]]; then
    echo "   Extension: $EXTENSION_PATH"
else
    echo "   ⚠️  Extension not found at expected path inside host app"
    echo "      Looking for system extension in bundle..."
    find "$OUTPUT_DIR/DecartCamHost.app" -name "*.systemextension" -type d 2>/dev/null | while read -r ext; do
        echo "      Found: $ext"
    done
fi

echo ""
echo "📝 To install:"
echo "   1. Open $OUTPUT_DIR/DecartCamHost.app"
echo "   2. Approve the system extension in System Settings > Privacy & Security"
echo "   3. 'Decart Camera' will appear in video applications"
echo ""
echo "⚠️  Note: For distribution, you must code-sign with a valid Developer ID"
echo "   and notarize the app. Unsigned builds only work with SIP disabled."
