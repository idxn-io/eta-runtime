#!/bin/bash
# Eta Worktree Management Utilities
# List, clean, and manage worktrees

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
    print_usage "manage-worktrees.sh <command> [args...]"
    echo
    echo "Commands:"
    echo "  list              - List all worktrees with status"
    echo "  clean             - Remove completed/merged worktrees"  
    echo "  clean-all         - Remove ALL worktrees (dangerous)"
    echo "  status <path>     - Show detailed status for a worktree"
    echo "  remove <path>     - Remove a specific worktree"
    echo "  disk-usage        - Show disk usage of all worktrees"
    echo
    echo "Examples:"
    echo "  ./manage-worktrees.sh list"
    echo "  ./manage-worktrees.sh clean" 
    echo "  ./manage-worktrees.sh remove ../eta-M13-vision"
    exit 1
}

# Ensure we're in the root worktree
if [ ! -d ".git" ] || [ -f ".git" ]; then
    print_error "Must run from the main worktree"
    exit 1
fi

if [ $# -lt 1 ]; then
    usage
fi

COMMAND="$1"
shift

case "$COMMAND" in
    "list")
        print_info "All git worktrees:"
        git worktree list
        echo
        
        print_info "Worktree details:"
        git worktree list --porcelain | awk '
        BEGIN { printf "%-25s %-20s %-15s %s\n", "PATH", "BRANCH", "STATUS", "HEAD" }
        /^worktree/ { path=$2 }
        /^HEAD/ { head=substr($2,1,8) }
        /^branch/ { branch=$2; gsub("refs/heads/", "", branch) }
        /^$/ { 
            status = "active"
            printf "%-25s %-20s %-15s %s\n", path, branch, status, head
        }'
        ;;
        
    "clean")
        print_info "Finding worktrees to clean..."
        
        # Get list of merged branches
        MERGED_BRANCHES=$(git branch --merged main | grep -E 'milestone/' | tr -d ' *' || true)
        
        if [ -z "$MERGED_BRANCHES" ]; then
            print_info "No merged milestone branches found"
            exit 0
        fi
        
        echo "Merged milestone branches:"
        echo "$MERGED_BRANCHES"
        echo
        
        # Find corresponding worktrees
        WORKTREES_TO_REMOVE=""
        while read -r line; do
            if [[ "$line" =~ ^worktree ]]; then
                WORKTREE_PATH=$(echo "$line" | awk '{print $2}')
            elif [[ "$line" =~ ^branch ]]; then
                BRANCH=$(echo "$line" | sed 's/branch refs\/heads\///')
                if echo "$MERGED_BRANCHES" | grep -q "^$BRANCH$"; then
                    WORKTREES_TO_REMOVE="$WORKTREES_TO_REMOVE $WORKTREE_PATH"
                fi
            fi
        done < <(git worktree list --porcelain)
        
        if [ -z "$WORKTREES_TO_REMOVE" ]; then
            print_info "No worktrees to clean"
            exit 0
        fi
        
        print_warn "Will remove the following worktrees:"
        for wt in $WORKTREES_TO_REMOVE; do
            echo "  $wt"
        done
        
        read -p "Continue? (y/N) " -n 1 -r
        echo
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            print_info "Cancelled"
            exit 0
        fi
        
        for wt in $WORKTREES_TO_REMOVE; do
            print_info "Removing worktree: $wt"
            git worktree remove "$wt" --force || print_warn "Failed to remove $wt"
        done
        
        # Prune any stale metadata
        git worktree prune
        print_info "Clean complete"
        ;;
        
    "clean-all")
        print_warn "This will remove ALL non-main worktrees!"
        git worktree list
        echo
        read -p "Are you absolutely sure? (y/N) " -n 1 -r
        echo
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            print_info "Cancelled"
            exit 0
        fi
        
        # Get all non-main worktrees
        MAIN_PATH=$(git worktree list | head -n1 | awk '{print $1}')
        WORKTREES=$(git worktree list | tail -n +2 | awk '{print $1}')
        
        for wt in $WORKTREES; do
            print_info "Removing worktree: $wt"
            git worktree remove "$wt" --force || print_warn "Failed to remove $wt"
        done
        
        git worktree prune
        print_info "All worktrees removed"
        ;;
        
    "status")
        if [ $# -lt 1 ]; then
            print_error "Status command requires a worktree path"
            usage
        fi
        
        WORKTREE_PATH="$1"
        
        if [ ! -d "$WORKTREE_PATH" ]; then
            print_error "Worktree path does not exist: $WORKTREE_PATH"
            exit 1
        fi
        
        print_info "Status for worktree: $WORKTREE_PATH"
        echo
        
        cd "$WORKTREE_PATH"
        
        # Basic git status
        echo "Git status:"
        git status --short || true
        echo
        
        # Show commits ahead/behind
        BRANCH=$(git branch --show-current)
        if [ -n "$BRANCH" ]; then
            echo "Branch: $BRANCH"
            git log --oneline -5
            echo
        fi
        
        # Show worktree metadata if it exists
        if [ -f ".eta/worktree-meta.json" ]; then
            echo "Worktree metadata:"
            cat .eta/worktree-meta.json | jq . 2>/dev/null || cat .eta/worktree-meta.json
            echo
        fi
        
        # Show disk usage
        if command -v du >/dev/null 2>&1; then
            echo "Disk usage:"
            du -sh . node_modules 2>/dev/null || true
        fi
        ;;
        
    "remove")
        if [ $# -lt 1 ]; then
            print_error "Remove command requires a worktree path"
            usage
        fi
        
        WORKTREE_PATH="$1"
        print_warn "Removing worktree: $WORKTREE_PATH"
        
        if git worktree remove "$WORKTREE_PATH" --force; then
            print_info "✓ Worktree removed successfully"
            git worktree prune
        else
            print_error "Failed to remove worktree"
            exit 1
        fi
        ;;
        
    "disk-usage")
        print_info "Disk usage for all worktrees:"
        echo
        
        TOTAL_SIZE=0
        git worktree list | while read -r line; do
            WORKTREE_PATH=$(echo "$line" | awk '{print $1}')
            BRANCH=$(echo "$line" | awk '{print $3}' | tr -d '[]')
            
            if [ -d "$WORKTREE_PATH" ] && command -v du >/dev/null 2>&1; then
                SIZE=$(du -sh "$WORKTREE_PATH" 2>/dev/null | cut -f1 || echo "unknown")
                NODE_MODULES_SIZE=""
                if [ -d "$WORKTREE_PATH/node_modules" ]; then
                    NODE_MODULES_SIZE=$(du -sh "$WORKTREE_PATH/node_modules" 2>/dev/null | cut -f1 || echo "unknown")
                    NODE_MODULES_SIZE=" (node_modules: $NODE_MODULES_SIZE)"
                fi
                printf "%-40s %-15s %s%s\n" "$WORKTREE_PATH" "$BRANCH" "$SIZE" "$NODE_MODULES_SIZE"
            fi
        done
        ;;
        
    *)
        print_error "Unknown command: $COMMAND"
        usage
        ;;
esac