# CAM API details and limits

From Autodesk's [Basic Milling Workflow API sample](https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/BasicMillingWorkflowSample_Sample.htm) unless a source is named. The API names were checked against Fusion's TypeScript typings (`cam.d.ts`, `core.d.ts`) on 2026-12-11. None of it has been run on a live Fusion here yet.

## Operations and parameters

- `setup.operations.createInput('<strategy>')` fails on an unknown strategy name, and `operations.add(input)` throws when the strategy does not fit the setup type ([Operations.createInput](https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/Operations_createInput.htm)).
- Parameters are set by name: `input.parameters.itemByName('<name>').expression = …`. A string value needs inner single quotes: `"'climb'"`. An expression can reference other parameters: `'0.75 * tool_diameter'`.
- The sample picks tools from a library loaded with `CAMManager.get().libraryManager.toolLibraries.toolLibraryAtURL(…)`, reading each tool's `tool_type` and `tool_diameter` parameters by name.
- After generation, `OperationBase.hasError` / `hasWarning` (with `error` / `warning` messages), `Operation.operationState` (`OperationStates`) and `Operation.isToolpathValid` report the result.

## NC program and post

- `nc_program_output_folder` takes forward slashes only.
- Post parameters such as `builtin_tolerance` are set without units, then applied with `updatePostParameters`.
- Call `postProcess` only after every operation in the program has finished generating.
- `postProcess` starts an export job. The sample waits until `app.hasActiveJobs` is false; without that wait Fusion can sit in an endless "Active job(s) detected" wait (FUS-216058). In fusion-kit the check goes in later short scripts, not in a wait inside the posting script.

## What Claude cannot check

- The CAM API cannot read the cutter positions a generated toolpath computed, and Claude cannot see Fusion's dialogs (Autodesk forum post on the Fusion MCP, read from a search snippet only; the page returned 403). An operation that generated with no error says nothing about collisions, gouges or material left behind.
- In a study where students reviewed Fusion toolpaths with seeded errors, collisions were caught reliably because simulation flags them ([ASEE](https://peer.asee.org/impact-of-ai-assisted-computer-aided-manufacturing-interfaces-on-engineering-students-cnc-programming-skills-and-strategic-thinking.pdf)). The user's simulation with stock is the collision check.
