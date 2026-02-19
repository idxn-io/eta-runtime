#!/bin/bash
# Eta Worktree Creation Script
# Creates a new worktree for milestone development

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

# Usage
usage() {
    print_usage "create-worktree.sh <milestone> <name> [base-branch]"
    echo
    echo "Examples:"
    echo "  ./create-worktree.sh M13 vision"
    echo "  ./create-worktree.sh M14 voice main"
    echo "  ./create-worktree.sh M15 cli feature/memory"
    echo
    echo "Arguments:"
    echo "  milestone     - Milestone number (M13, M14, etc.)"  
    echo "  name          - Descriptive name (vision, voice, cli, etc.)"
    echo "  base-branch   - Branch to branch from (default: main)"
    exit 1
}

# Validate arguments
if [ $# -lt 2 ] || [ $# -gt 3 ]; then
    print_error "Invalid number of arguments"
    usage
fi

MILESTONE="$1"
NAME="$2"
BASE_BRANCH="${3:-main}"

# Validate milestone format
if ! echo "$MILESTONE" | grep -qE '^M[0-9]+$'; then
    print_error "Invalid milestone format. Use M1, M2, M13, etc."
    exit 1
fi

# Ensure we're in the root worktree
if [ ! -d ".git" ] || [ -f ".git" ]; then
    print_error "Must run from the main worktree (not a linked worktree)"
    exit 1
fi

ROOT_PATH="$(pwd)"
BRANCH_NAME="milestone/${MILESTONE}-${NAME}"
WORKTREE_NAME="eta-${MILESTONE}-${NAME}"
WORKTREE_PATH="../${WORKTREE_NAME}"

print_info "Creating worktree for ${MILESTONE}: ${NAME}"
print_info "Branch: ${BRANCH_NAME}"
print_info "Path: ${WORKTREE_PATH}"

# Check if branch already exists
if git show-ref --verify --quiet "refs/heads/${BRANCH_NAME}"; then
    print_error "Branch ${BRANCH_NAME} already exists"
    print_info "Use: git worktree add ${WORKTREE_PATH} ${BRANCH_NAME}"
    exit 1
fi

# Check if worktree path already exists
if [ -d "$WORKTREE_PATH" ]; then
    print_error "Directory ${WORKTREE_PATH} already exists"
    exit 1
fi

# Create the worktree
print_info "Creating git worktree..."
if git worktree add "$WORKTREE_PATH" -b "$BRANCH_NAME" "$BASE_BRANCH"; then
    print_info "✓ Worktree created successfully"
else
    print_error "Failed to create worktree"
    exit 1
fi

# Run the setup script in the new worktree
print_info "Running worktree setup..."
cd "$WORKTREE_PATH"

if [ -f ".eta/worktree-setup.sh" ]; then
    bash .eta/worktree-setup.sh
else
    print_error "Setup script not found in worktree"
    exit 1
fi

cd "$ROOT_PATH"

# Success message
print_info "Worktree ready!"
echo
print_info "To start working:"
echo -e "  ${BLUE}cd ${WORKTREE_PATH}${NC}"
echo -e "  ${BLUE}npm run dev${NC}  # or your development command"
echo
print_info "To clean up when done:"
echo -e "  ${BLUE}git worktree remove ${WORKTREE_PATH}${NC}"
echo
print_info "All worktrees:"
git worktree list