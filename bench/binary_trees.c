/* binary_trees.c -- reference for binary_trees.ic: the same trees, built and freed in the
 * same order.
 *
 * The Ichor type is `enum Tree { Leaf, Node(Box<Tree>, Box<Tree>) }`. Here that is a
 * tagged struct whose children are malloc'ed; the root of each tree is a plain value, as
 * it is in Ichor, and every child (leaves included) is one heap allocation.
 *
 * Builds one "stretch" tree, keeps one long-lived tree alive, and builds and discards
 * many short-lived trees of each even depth, counting nodes as it goes.
 *
 * Build: gcc -O3 -std=c11 binary_trees.c
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define MIN_DEPTH 4
#define MAX_DEPTH 16

typedef struct Tree {
    int is_node;
    struct Tree *left, *right;
} Tree;

/* Builds a tree of the given depth straight into *t. */
static void build_into(Tree *t, uint64_t depth) {
    if (depth == 0) {
        t->is_node = 0;
        return;
    }
    t->is_node = 1;
    t->left = malloc(sizeof(Tree));
    if (!t->left) exit(1);
    build_into(t->left, depth - 1);
    t->right = malloc(sizeof(Tree));
    if (!t->right) exit(1);
    build_into(t->right, depth - 1);
}

static Tree build(uint64_t depth) {
    Tree t;
    build_into(&t, depth);
    return t;
}

static uint64_t count_nodes(const Tree *t) {
    if (!t->is_node) return 1;
    return 1 + count_nodes(t->left) + count_nodes(t->right);
}

/* Frees the children of `t` (the value itself is not heap allocated). */
static void drop(Tree *t) {
    if (!t->is_node) return;
    drop(t->left);
    free(t->left);
    drop(t->right);
    free(t->right);
}

int main(void) {
    {
        Tree stretch = build(MAX_DEPTH + 1);
        printf("%d %llu\n", MAX_DEPTH + 1, (unsigned long long)count_nodes(&stretch));
        drop(&stretch);
    }

    Tree long_lived = build(MAX_DEPTH);

    for (uint64_t depth = MIN_DEPTH; depth <= MAX_DEPTH; depth += 2) {
        uint64_t iterations = (uint64_t)1 << (MAX_DEPTH - depth + MIN_DEPTH);
        uint64_t total = 0;
        for (uint64_t i = 0; i < iterations; i++) {
            Tree t = build(depth);
            total += count_nodes(&t);
            drop(&t);
        }
        printf("%llu %llu %llu\n", (unsigned long long)iterations, (unsigned long long)depth,
               (unsigned long long)total);
    }

    printf("%d %llu\n", MAX_DEPTH, (unsigned long long)count_nodes(&long_lived));
    drop(&long_lived);
    return 0;
}
