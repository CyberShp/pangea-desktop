"""Skill entry point for pangea-build-v1."""
import sys
from pathlib import Path

# Isolated Python does not automatically search the script directory.
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from backend import run_skill

if __name__ == "__main__":
    run_skill("artifacts")
