#!/bin/bash
# Eta Worktree Setup Script
# Sets up a new worktree with all necessary dependencies and config files

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Print with color
print_info() { echo -e "${GREEN}[INFO]${NC} $1"; }
print_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
print_error() { echo -e "${RED}[ERROR]${NC} $1"; }

# Check if we're in a worktree
if [ ! -f ".git" ] || ! grep -q "gitdir:" ".git" 2>/dev/null; then
    print_error "This script must be run from within a git worktree"
    exit 1
fi

# Get the root worktree path
ROOT_WORKTREE_PATH=$(git rev-parse --show-toplevel)
if [ $? -ne 0 ]; then
    print_error "Could not determine root worktree path"
    exit 1
fi

print_info "Setting up worktree: $(pwd)"
print_info "Root worktree: $ROOT_WORKTREE_PATH"

# Step 1: Install dependencies
print_info "Installing dependencies with npm..."
if [ -f "$ROOT_WORKTREE_PATH/package-lock.json" ]; then
    # Use npm ci for faster, reproducible installs
    npm ci --silent
else
    # Fallback to npm install
    npm install --silent
fi

if [ $? -eq 0 ]; then
    print_info "✓ Dependencies installed successfully"
else
    print_error "Failed to install dependencies"
    exit 1
fi

# Step 2: Copy essential files from root worktree
print_info "Copying configuration files..."

# List of files to copy (if they exist)
CONFIG_FILES=(
    ".env"
    ".env.local" 
    ".eta/config.json"
    "uorchestrator.json"
)

for file in "${CONFIG_FILES[@]}"; do
    if [ -f "$ROOT_WORKTREE_PATH/$file" ]; then
        # Create directory structure if needed
        mkdir -p "$(dirname "$file")"
        cp "$ROOT_WORKTREE_PATH/$file" "$file"
        print_info "✓ Copied $file"
    fi
done

# Step 3: Build the project
print_info "Building project..."
if npm run build --silent; then
    print_info "✓ Build successful"
else
    print_warn "Build failed - this may be expected for incomplete milestones"
fi

# Step 4: Create worktree-specific metadata
WORKTREE_META=".eta/worktree-meta.json"
BRANCH_NAME=$(git branch --show-current)
MILESTONE=$(echo "$BRANCH_NAME" | grep -o 'M[0-9]\+' || echo "unknown")

cat > "$WORKTREE_META" << EOF
{
  "created": "$(date -Iseconds)",
  "branch": "$BRANCH_NAME",
  "milestone": "$MILESTONE",
  "rootWorktree": "$ROOT_WORKTREE_PATH",
  "setupVersion": "1.0"
}
EOF

print_info "✓ Created worktree metadata"

# Step 5: Run any additional setup commands
if [ -f ".eta/worktree-setup.json" ]; then
    print_info "Running custom setup commands..."
    # TODO: Parse and execute commands from JSON
    # For now, just inform that the file exists
    print_info "✓ Found custom setup config (not yet implemented)"
fi

# Summary
print_info "Worktree setup complete!"
print_info "Branch: $BRANCH_NAME"
print_info "Milestone: $MILESTONE"
print_info "Ready for development"

# Show disk usage
if command -v du >/dev/null 2>&1; then
    DISK_USAGE=$(du -sh node_modules 2>/dev/null | cut -f1 || echo "unknown")
    print_info "node_modules size: $DISK_USAGE"
fi