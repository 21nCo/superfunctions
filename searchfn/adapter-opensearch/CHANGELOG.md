# Changelog

## 0.2.1

With `@searchfn/adapter-elasticsearch` 0.1.3:

- **Scores and order can change** in a search with `namespaceFilter` or `regionFilter`. A document scores the boost of a field for each query word the field has, once more for a fuzzy match of the word, and once more for each kind of match of the whole query (phrase, fuzzy, prefix). A field pattern such as `title*` counts as one field. How rare a word is, how often it occurs and how long the text is no longer count. Documents with equal scores are ordered by ID.
- With a filter, a keyword field is found by its whole value and also by a single word of the query. A field of numbers, dates or booleans has no match for other text, and the search goes on with the other fields.
- A `prefix` search with a filter matches the words in any order, and `prefix` and `fuzzy` are no longer limited to 50 similar words.
- In a long `fuzzy` search with a filter, the words after the first 128 divided by the number of fields count together as one word. OpenSearch can refuse a fuzzy search when its words times its fields come to about 1,000 or more, because of its limit on the parts of a query (1,024 by default). In every search with a filter, a field that several patterns name counts once for each of them.
- A search without a filter is the same as before. No re-indexing. We recommend this update for shared indexes.
