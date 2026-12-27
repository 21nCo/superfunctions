# Changelog

## 0.2.1

With `@searchfn/adapter-elasticsearch` 0.1.3:

- **Scores and order can change** in a search with `namespaceFilter` or `regionFilter`. A document scores the boost of a field for each query word the field has, once more for a fuzzy match of the word, and once more for each kind of match of the whole query (phrase, fuzzy, prefix). A field pattern such as `title*` counts as one field. How rare a word is, how often it occurs and how long the text is no longer count. Documents with equal scores are ordered by ID.
- With a filter, a keyword field is found by its whole value and also by a single word of the query. A field of numbers, dates or booleans has no match for other text, and the search goes on with the other fields.
- A `prefix` search with a filter matches the words in any order, and `prefix` and `fuzzy` are no longer limited to 50 similar words.
- In a long `fuzzy` search with a filter, the words after the first 128 divided by the number of fields count together as one word. OpenSearch can refuse a fuzzy search when its words times its fields come to about 1,000 or more, because of its limit on the parts of a query (1,024 by default). In every search with a filter, a field that several patterns name counts once for each of them.
- In an index of your own with a synonym of several words, a search with a filter finds the synonym when it is the whole query, not when it is part of a longer one.
- With a filter, a search over a field pattern such as `*` sends every word to every field the pattern covers, and a dynamically mapped string field counts twice (the field and its `.keyword`). OpenSearch can refuse such a search on an index with many fields: with the default limit, for example, 8 words over 60 string fields, or 4 words over 40 string fields with `prefix` and `fuzzy`. Naming the fields to search lowers the number.
- List every field you search in `searchFields` when the index is created: the engine chooses the type of any other field from the first value it receives, and that type decides how the field is matched and scored. If the engine has already chosen a type for such a field, create the index again with the field listed and index the documents again.
- A search without a filter is the same as before. The update itself needs no re-indexing. We recommend this update for shared indexes.
