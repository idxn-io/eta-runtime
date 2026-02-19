#!/bin/bash
# Eta Integration Testing for Worktrees
# Tests integration between milestones before merging

set -e

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

print_info() { echo -e "${GREEN}[INFO]${NC} $1"; }
print_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
print_error() { echo -e "${RED}[ERROR]${NC} $1"; }
print_usage() { echo -e "${BLUE}[USAGE]${NC} $1"; }

usage() {
    print_usage "integration-test.sh <milestone1> <milestone2> [...]"
    echo
    echo "Creates a temporary integration worktree that merges multiple milestone branches"
    echo "and runs the full test suite to verify they work together."
    echo
    echo "Examples:"
    echo "  ./integration-test.sh M13-vision M14-voice"
    echo "  ./integration-test.sh M8-cron M9-subagents M10-memory"
    echo
    echo "The script will:"
    echo "  1. Create a temporary worktree from main"
    echo "  2. Merge all specified milestone branches"
    echo "  3. Install dependencies and run tests"
    echo "  4. Report success/failure"
    echo "  5. Clean up the temporary worktree"
    exit 1
}

if [ $# -lt 2 ]; then
    print_error "Need at least 2 milestones to test integration"
    usage
fi

# Ensure we're in the root worktree
if [ ! -d ".git" ] || [ -f ".git" ]; then
    print_error "Must run from the main worktree"
    exit 1
fi

MILESTONES=("$@")
INTEGRATION_BRANCH="integration/$(date +%Y%m%d-%H%M%S)"
INTEGRATION_PATH="../eta-integration-test"

print_info "Creating integration test for: ${MILESTONES[*]}"

# Clean up function
cleanup() {
    if [ -d "$INTEGRATION_PATH" ]; then
        print_info "Cleaning up integration worktree..."
        cd "$(dirname "$0")/.." # Back to main repo
        git worktree remove "$INTEGRATION_PATH" --force 2>/dev/null || true
        git branch -D "$INTEGRATION_BRANCH" 2>/dev/null || true
    fi
}

# Set up cleanup on exit
trap cleanup EXIT

# Create integration worktree
print_info "Creating integration worktree: $INTEGRATION_PATH"
if ! git worktree add "$INTEGRATION_PATH" -b "$INTEGRATION_BRANCH" main; then
    print_error "Failed to create integration worktree"
    exit 1
fi

cd "$INTEGRATION_PATH"

# Setup the worktree
print_info "Setting up integration environment..."
if [ -f ".eta/worktree-setup.sh" ]; then
    bash .eta/worktree-setup.sh
else
    # Fallback setup
    npm ci --silent
fi

# Merge all milestone branches
print_info "Merging milestone branches..."
FAILED_MERGES=()

for milestone in "${MILESTONES[@]}"; do
    BRANCH_NAME="milestone/${milestone}"
    
    # Check if branch exists
    if ! git show-ref --verify --quiet "refs/heads/${BRANCH_NAME}"; then
        print_warn "Branch ${BRANCH_NAME} not found, skipping"
        FAILED_MERGES+=("$milestone")
        continue
    fi
    
    print_info "Merging $BRANCH_NAME..."
    if git merge "$BRANCH_NAME" --no-edit; then
        print_info "✓ Merged $milestone successfully"
    else
        print_error "✗ Failed to merge $milestone"
        print_error "Merge conflicts in integration. Manual resolution needed."
        
        # Show conflict files
        echo "Conflicted files:"
        git diff --name-only --diff-filter=U || true
        
        FAILED_MERGES+=("$milestone")
        # Don't exit - show all merge issues
    fi
done

# Report merge status
if [ ${#FAILED_MERGES[@]} -gt 0 ]; then
    print_error "Failed to merge: ${FAILED_MERGES[*]}"
    print_error "Integration test cannot proceed with merge conflicts"
    exit 1
fi

print_info "All milestones merged successfully!"

# Install any new dependencies from merged branches
print_info "Updating dependencies after merge..."
npm install --silent

# Run tests
print_info "Running integration tests..."
echo "================================"

TEST_RESULTS=()

# Run unit tests
print_info "Running unit tests..."
if npm test 2>&1; then
    print_info "✓ Unit tests passed"
    TEST_RESULTS+=("unit:pass")
else
    print_error "✗ Unit tests failed"
    TEST_RESULTS+=("unit:fail")
fi

# Run build
print_info "Running build..."
if npm run build 2>&1; then
    print_info "✓ Build successful"
    TEST_RESULTS+=("build:pass")
else
    print_error "✗ Build failed"
    TEST_RESULTS+=("build:fail")
fi

# Run type check if available
if npm run type-check >/dev/null 2>&1; then
    print_info "Running type check..."
    if npm run type-check 2>&1; then
        print_info "✓ Type check passed"
        TEST_RESULTS+=("types:pass")
    else
        print_error "✗ Type check failed"
        TEST_RESULTS+=("types:fail")
    fi
fi

# Run lint if available
if npm run lint >/dev/null 2>&1; then
    print_info "Running linter..."
    if npm run lint 2>&1; then
        print_info "✓ Linting passed"
        TEST_RESULTS+=("lint:pass")
    else
        print_error "✗ Linting failed"
        TEST_RESULTS+=("lint:fail")
    fi
fi

echo "================================"

# Summary
FAILED_TESTS=()
for result in "${TEST_RESULTS[@]}"; do
    if [[ "$result" == *":fail" ]]; then
        FAILED_TESTS+=("${result%:*}")
    fi
done

print_info "Integration Test Summary"
print_info "Milestones: ${MILESTONES[*]}"

if [ ${#FAILED_TESTS[@]} -eq 0 ]; then
    print_info "🎉 ALL TESTS PASSED!"
    print_info "✓ Milestones are ready for integration"
    exit 0
else
    print_error "❌ Some tests failed: ${FAILED_TESTS[*]}"
    print_error "✗ Integration issues detected"
    print_error "Review the output above and fix issues before merging"
    exit 1
fi