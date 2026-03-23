I have fully cleaned and structured datasets for the Quran, authentic Hadith collections, and complete Quran Tafsir. 

The objective is to build a knowledge graph that links Quran verses, Hadith, and Tafsir in a meaningful and queryable way. Relationships should reflect citations, explanations, thematic links, rulings, and evidentiary chains where applicable. The priority is deterministic and rule based relationship building using the structure of the data itself. Use large language models only where strictly necessary, such as controlled relationship inference or normalization, and keep their usage minimal.

This knowledge graph will serve two purposes. First, it will act as the primary retrieval layer for a RAG system. Second, it should support strong standalone querying without relying on embeddings alone, producing answers that are more precise and grounded than standard semantic retrieval.

The end goal is high fidelity, transparent, and explainable retrieval where every answer can be traced back through the graph to Quran, Hadith, and Tafsir sources.