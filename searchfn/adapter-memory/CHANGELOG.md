# Changelog

## 0.2.1

- **Scores and order can change** in a search with `fields`, `namespaceFilter` or `regionFilter`. Its scores are computed from the documents the filters allow and from the searched fields: the number of documents with a word, the average length, the length of each document, and the words that `prefix` and `fuzzy` match.
- `searchAll` runs no pipeline stage for a resource without a document the filters allow.
- A search without `fields` and without a filter has the same scores as in 0.2.0. No re-indexing.
