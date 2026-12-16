//! The skeleton is reused across expansions, offsets and pages of a snapshot.
use super::history::{Key, Reading};
use std::collections::HashSet;

pub(super) struct Tree {
    roots: Vec<usize>,
    children: Vec<Vec<usize>>,
}

impl Tree {
    pub fn new(rows: &[Reading], order: &[usize]) -> Self {
        let mut active = vec![false; rows.len()];
        for &i in order {
            active[i] = true;
        }
        let mut tree = Self {
            roots: Vec::new(),
            children: vec![Vec::new(); rows.len()],
        };
        for &i in order {
            if let Some(p) = rows[i].parent.filter(|&p| active[p]) {
                tree.children[p].push(i);
            } else {
                tree.roots.push(i);
            }
        }
        tree
    }

    // Iterative pre-order avoids stack overflow and quadratic copies of
    // ancestor chains. Visit hidden nodes too: a collapsed child must not
    // resurface as a root when recovering a cycle in the second pass.
    pub fn visit(
        &self,
        rows: &[Reading],
        order: &[usize],
        expanded: bool,
        exceptions: &HashSet<(i32, u64)>,
        mut emit: impl FnMut(usize, &[Key], bool),
    ) {
        let mut seen = vec![false; rows.len()];
        let mut lineage = Vec::new();
        let mut stack = Vec::new();
        for &root in self.roots.iter().chain(order) {
            if seen[root] {
                continue;
            }
            stack.push((root, 0, true));
            while let Some((i, depth, visible)) = stack.pop() {
                if std::mem::replace(&mut seen[i], true) {
                    continue;
                }
                let children = &self.children[i];
                let key = rows[i].sample.key();
                let show = visible && (expanded != exceptions.contains(&(key.0, key.1.to_bits())));
                if visible {
                    lineage.truncate(depth);
                    emit(i, &lineage, !children.is_empty());
                    if show {
                        lineage.push(key);
                    }
                }
                stack.extend(children.iter().rev().map(|&child| (child, depth + 1, show)));
            }
        }
    }
}
