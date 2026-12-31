---
title: The common pattern
description: See how AuthFn separates the app declaration from server startup.
---

Functions that support app declarations, such as AuthFn, use two steps. A declaration tells tools what the app needs. Starting the server wires that declaration to your application's runtime services. Other server functions have their own setup. Follow the setup guide for the function you choose.

## Declare the app

Set schema, plugins and app configuration when you declare the function. Tools such as the Superfunctions CLI can load the declaration to discover schemas during migration setup. Keep it safe to import in an empty environment, before a database, network connection or secrets are available.

A function that exposes its tables through the common migration interface provides a `getSchema()` method returning `{ version, schemas }`. AuthFn follows this form. Some server functions manage their own migrations, and servers without tables can use the same setup split without a schema. Follow the function's own migration instructions when you set it up.

## Start the server

Call the declaration's `createServer({ database, ... })` with the services it needs. Supply the database as `database` when the function uses one. Pass credentials, provider instances, queues and callbacks at this step. This keeps runtime dependencies out of the declaration that tooling loads.

Mount the resulting router in your application if the function exposes HTTP routes. Shared HTTP adapters can connect a compatible router to the framework you already use.

Run the two steps with an in-memory AuthFn server. [Getting started](/docs/getting-started)

## Tools have their own setup

CliFn is a toolkit for building CLIs, IconFn provides icons, and ExtFn helps build browser extensions. These use their own entry points and setup. Check the function index for their docs. [Functions](/docs/functions)
