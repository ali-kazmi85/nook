# Nook --- Product Requirements Document

**Product:** Nook\
**Tagline:** One name. One space. Everyone together.\
**Document Type:** Product Requirements Document (PRD)\
**Status:** Initial Draft\
**Version:** 1.1\
**Product Type:** Realtime collaborative whiteboard web application

------------------------------------------------------------------------

## 1. Product Overview

### 1.1 Vision

Nook is a lightweight, browser-based collaborative whiteboard that lets
people create and work together in a shared visual space without
accounts, registration, or authentication.

The experience should be frictionless:

1.  A user opens Nook.
2.  Enters a whiteboard name and a display name.
3.  Nook creates the whiteboard if it does not already exist.
4.  If it exists, the user joins the existing whiteboard.
5.  Other participants can join by entering the same whiteboard name.
6.  Everyone sees and edits the same canvas, with changes synchronized
    in real time.

The product should start with essential whiteboarding capabilities while
providing an extensible foundation for more advanced collaboration
features.

### 1.2 Product Goals

-   Make collaborative whiteboarding accessible without registration.
-   Provide a seamless, low-latency, multi-user editing experience.
-   Ensure board content persists across browser sessions and
    disconnections.
-   Support simultaneous editing without silently overwriting other
    participants' changes.
-   Keep the interface intuitive and lightweight.
-   Establish an extensible foundation for advanced whiteboarding
    capabilities.

### 1.3 Non-Goals

The initial product will not attempt to provide:

-   User accounts, authentication, or identity management.
-   Organization or team management.
-   Role-based access control.
-   Private workspaces with managed permissions.
-   Video conferencing or audio communication.
-   Project management or task tracking.
-   Full feature parity with Miro, FigJam, or similar products.

------------------------------------------------------------------------

## 2. Target Users and Use Cases

### 2.1 Target Users

-   Developers collaborating on architecture diagrams.
-   Product managers conducting brainstorming sessions.
-   Designers sharing ideas and wireframes.
-   Teams conducting remote workshops.
-   Individuals who need a quick, informal collaboration space.

### 2.2 Primary Use Cases

**UC-01: Create a Whiteboard**

A user enters a whiteboard name. Nook creates a persistent board if one
does not already exist and opens it for the user.

**UC-02: Join an Existing Whiteboard**

A user enters the name of an existing whiteboard. Nook opens that board
and connects the user to its active participants.

**UC-03: Collaborate in Real Time**

Multiple participants add, edit, move, or remove objects. All connected
participants see the changes without refreshing the page.

**UC-04: Resume a Previous Session**

A participant returns to an existing board after closing their browser.
The previously saved content is restored.

**UC-05: Observe Other Participants**

Participants can see who else is currently on the board, including their
display names and cursor positions.

------------------------------------------------------------------------

## 3. User Experience and Application Flow

### 3.1 Landing Page

The landing page should be minimal and communicate the product's core
promise.

Required elements:

-   Nook branding and tagline: **One name. One space. Everyone
    together.**
-   Whiteboard name input.
-   Display name input.
-   Create / Join button.
-   Brief explanation that anyone entering the same whiteboard name will
    join the same workspace.

The user should not have to choose between creating and joining. The
board name determines the destination.

### 3.2 Whiteboard Name Resolution

When a user submits a name:

1.  Validate the input.
2.  Normalize the name by trimming surrounding whitespace and applying
    consistent case handling.
3.  Look up a board using the normalized name.
4.  If it exists, join it.
5.  Otherwise, create it and join it.
6.  Establish a real-time connection.
7.  Load the board's persisted state.

Board names should be unique after normalization. The same name with
different capitalization or surrounding whitespace should resolve to the
same board.

### 3.3 Whiteboard Interface

The workspace should contain:

-   **Top toolbar:** Nook branding, board name, participant count,
    sharing information, and export actions.
-   **Left toolbar:** Drawing and object creation tools.
-   **Main canvas:** Infinite or effectively unbounded working area.
-   **Participant indicators:** Display names and presence information.
-   **Contextual toolbar:** Editing options based on the selected
    object.

### 3.4 Participant Identity

Since authentication is not required, users provide a display name when
joining.

Each browser session receives a temporary participant identifier.
Display names do not need to be unique; participants are distinguished
internally by their session identifiers.

------------------------------------------------------------------------

## 4. Functional Requirements

### 4.1 Whiteboard Management

  -----------------------------------------------------------------------
  ID                      Requirement             Priority
  ----------------------- ----------------------- -----------------------
  WB-01                   Create a whiteboard     P0
                          using a name.           

  WB-02                   Automatically join an   P0
                          existing board when its 
                          name is entered.        

  WB-03                   Normalize board names   P0
                          consistently.           

  WB-04                   Persist board contents  P0
                          across sessions.        

  WB-05                   Generate a shareable    P0
                          URL for each board.     

  WB-06                   Allow users to rename a P2
                          board.                  

  WB-07                   Allow users to delete a P2
                          board.                  

  WB-08                   Support board discovery P3
                          or listing.             
  -----------------------------------------------------------------------

### 4.2 Canvas Interaction

  ID       Requirement                            Priority
  -------- -------------------------------------- ----------
  CAN-01   Infinite canvas with pan and zoom.     P0
  CAN-02   Select and deselect objects.           P0
  CAN-03   Move objects using drag and drop.      P0
  CAN-04   Resize and rotate supported objects.   P1
  CAN-05   Multi-select objects.                  P1
  CAN-06   Delete selected objects.               P0
  CAN-07   Undo and redo operations.              P1
  CAN-08   Zoom controls and fit-to-content.      P0
  CAN-09   Grid and alignment guides.             P2

### 4.3 Whiteboarding Tools

  Tool               Capabilities                                    Priority
  ------------------ ----------------------------------------------- ----------
  Selection          Select, move, resize, and delete objects.       P0
  Freehand drawing   Draw using mouse, trackpad, or touch input.     P0
  Eraser             Remove drawing strokes.                         P0
  Text               Add and edit text objects.                      P0
  Sticky notes       Create, edit, and reposition notes.             P0
  Shapes             Rectangles, circles, lines, and arrows.         P0
  Connectors         Connect objects using directional connectors.   P1
  Images             Upload and position images.                     P2
  Frames             Group and organize canvas areas.                P3

### 4.4 Real-Time Collaboration

Real-time collaboration is a core product capability.

  -----------------------------------------------------------------------
  ID                      Requirement             Priority
  ----------------------- ----------------------- -----------------------
  RT-01                   Synchronize canvas      P0
                          modifications across    
                          connected participants. 

  RT-02                   Support simultaneous    P0
                          editing by multiple     
                          participants.           

  RT-03                   Display other           P0
                          participants' cursors.  

  RT-04                   Display active          P0
                          participant names.      

  RT-05                   Reflect object          P1
                          selection by other      
                          participants.           

  RT-06                   Handle temporary        P0
                          network disconnections. 

  RT-07                   Reconnect automatically P0
                          when connectivity       
                          returns.                

  RT-08                   Recover missed updates  P0
                          after reconnection.     

  RT-09                   Prevent conflicting     P0
                          edits from silently     
                          overwriting changes.    

  RT-10                   Show connection status  P0
                          to participants.        
  -----------------------------------------------------------------------

Presence information, such as cursor position and active selection,
should be ephemeral and should not be persisted as part of the board
document.

### 4.5 Persistence

Board content must survive:

-   Browser refreshes.
-   Browser closure.
-   Participant disconnections.
-   Server restarts.
-   Temporary network outages.

Nook should persist board changes incrementally rather than relying
exclusively on periodic full-board saves.

The application must be able to load a previously persisted board and
restore its latest valid state.

### 4.6 Export

The initial version should support:

-   Exporting the complete canvas as PNG.
-   Exporting the canvas as SVG where practical.

Export should preserve object positioning, colors, text, and shapes.

------------------------------------------------------------------------

## 5. Non-Functional Requirements

### 5.1 Performance

  -----------------------------------------------------------------------
  Metric                              Target
  ----------------------------------- -----------------------------------
  Initial application load            Under 3 seconds on a reasonable
                                      broadband connection

  Real-time update propagation        P95 under 200 ms under normal
                                      network conditions

  Board loading                       Under 2 seconds for a typical board

  Canvas interaction                  Smooth 60 FPS under normal
                                      workloads

  Reconnection                        Automatic, without requiring a page
                                      refresh
  -----------------------------------------------------------------------

These are initial engineering targets and should be validated through
performance testing.

### 5.2 Scalability

The system should:

-   Support multiple independent whiteboards.
-   Support multiple concurrent participants per board.
-   Isolate collaboration traffic between boards.
-   Scale real-time connections independently of application APIs where
    necessary.
-   Avoid requiring all board content to remain in memory indefinitely.

Initial capacity targets:

-   100 concurrent participants per whiteboard.
-   1,000 concurrent participants across the application.
-   No hard architectural dependency on these initial limits.

### 5.3 Reliability

-   A temporary participant disconnection must not affect other
    participants.
-   Server restarts must not result in data loss.
-   Reconnection must restore the latest persisted state.
-   Duplicate operations must not result in duplicate objects.
-   Updates must be processed in a consistent and recoverable manner.

### 5.4 Security and Privacy

Nook deliberately does not implement authentication.

Consequently:

-   Anyone who knows a board name can access and modify its contents.
-   Board names must not be treated as secure credentials.
-   The system must use HTTPS and secure WebSocket connections.
-   Input must be validated and sanitized.
-   Uploaded files must be validated.
-   Server-side limits should protect against abuse and oversized
    payloads.
-   Rate limiting should be applied to board creation and connection
    attempts.
-   Board names should not expose internal database identifiers.

The UI should clearly communicate that boards are accessible to anyone
who knows their name.

------------------------------------------------------------------------

## 6. Technical and Architectural Considerations

The implementation should be technology-agnostic at the product level,
but the architecture should support the following capabilities.

### 6.1 High-Level Architecture

The system consists of:

1.  **Web Client:** Renders the canvas, handles user interactions, and
    maintains local board state.
2.  **Application API:** Handles board creation, lookup, metadata, and
    persistence operations.
3.  **Realtime Gateway:** Manages WebSocket connections, participant
    presence, and event distribution.
4.  **Persistence Layer:** Stores board documents and incremental
    changes.
5.  **Object Storage:** Stores uploaded images and other binary assets
    when image support is introduced.

### 6.2 Realtime Synchronization Model

The application should use a synchronization model that supports
concurrent editing.

Recommended considerations:

-   Represent canvas elements as uniquely identified objects.
-   Represent user modifications as operations or document updates.
-   Synchronize changes incrementally instead of transmitting the entire
    canvas.
-   Ensure operations can be safely retried.
-   Handle concurrent updates deterministically.
-   Maintain a recoverable state after disconnects.

A CRDT-based approach or an equivalent conflict-resolution strategy
should be evaluated.

The architecture should separate:

-   Persistent document state.
-   Ephemeral participant presence.
-   Transport and connection management.

### 6.3 Data Model

Suggested core entities:

**Whiteboard** - id - name - normalized_name - created_at - updated_at -
document_version

**BoardObject** - id - board_id - type - properties - position -
dimensions - z_index - created_at - updated_at

**BoardOperation** - id - board_id - participant_id - operation_type -
payload - sequence_number - created_at

**ParticipantSession** - id - board_id - display_name - connected_at -
last_seen_at

Participant sessions should be temporary and should not be treated as
permanent user accounts.

### 6.4 Suggested Technology Choices

These are implementation suggestions, not mandatory product
requirements.

  Layer                      Suggested Technology
  -------------------------- --------------------------------------------------------
  Frontend                   React + TypeScript
  Canvas                     tldraw SDK or a custom Konva-based canvas
  Backend                    Node.js + Hono
  Realtime                   WebSockets
  Database                   PostgreSQL
  Realtime synchronization   Yjs or an equivalent CRDT solution
  Presence                   WebSocket-based ephemeral state
  File storage               S3-compatible object storage
  Deployment                 A platform supporting persistent WebSocket connections

The canvas library and synchronization framework should be evaluated
together. The goal is to avoid building complex canvas primitives and
concurrency handling unnecessarily.

------------------------------------------------------------------------

## 7. MVP Scope

The MVP should deliver a functional collaborative whiteboard, not merely
demonstrate WebSocket synchronization.

### Included in MVP

-   Nook landing page with board name and display name inputs.
-   Automatic board creation and joining.
-   Persistent whiteboards.
-   Shareable board URLs.
-   Infinite canvas with pan and zoom.
-   Selection and object manipulation.
-   Freehand drawing and eraser.
-   Text objects.
-   Sticky notes.
-   Basic shapes and arrows.
-   Real-time synchronization.
-   Participant presence and live cursors.
-   Automatic reconnection.
-   Undo and redo.
-   PNG export.
-   Basic input validation and abuse protection.

### Excluded from MVP

-   Authentication and user accounts.
-   Access permissions.
-   Board ownership.
-   Comments and reactions.
-   Image uploads.
-   Templates.
-   Frames and advanced grouping.
-   Version history and playback.
-   Mobile-specific editing optimizations.
-   Voice and video communication.
-   AI-assisted diagramming.

------------------------------------------------------------------------

## 8. Future Roadmap

### Phase 1: Core Whiteboarding

-   Board creation and joining.
-   Basic canvas tools.
-   Real-time collaboration.
-   Persistence.
-   Participant presence.

### Phase 2: Enhanced Collaboration

-   Connectors and advanced shapes.
-   Multi-selection and grouping.
-   Image uploads.
-   Improved alignment and snapping.
-   SVG and PDF export.
-   Better mobile and tablet support.

### Phase 3: Advanced Platform Capabilities

-   Templates and reusable components.
-   Board duplication.
-   Version history.
-   Playback of collaboration sessions.
-   Comments and reactions.
-   Advanced participant permissions.
-   AI-assisted diagram generation.

------------------------------------------------------------------------

## 9. Acceptance Criteria

The MVP will be considered complete when the following scenarios pass.

**AC-01: Board Creation** - A user enters a previously unused board
name. - Nook creates the board. - The user is redirected to the
workspace.

**AC-02: Joining an Existing Board** - A second user enters the same
board name. - Nook joins the existing board. - Both users see the same
canvas.

**AC-03: Concurrent Editing** - Two users create different objects
simultaneously. - Both objects appear on both clients. - Neither
modification is lost.

**AC-04: Live Drawing** - One user draws on the canvas. - Other
connected participants see the drawing without refreshing.

**AC-05: Presence** - Connected participants can see other participants'
names and cursors. - Disconnected participants eventually disappear from
the active participant list.

**AC-06: Persistence** - A user creates and modifies a board. - All
participants leave. - A new user subsequently joins using the same
name. - The previously saved board content is restored.

**AC-07: Network Recovery** - A participant temporarily loses
connectivity. - Other participants continue working. - The disconnected
participant reconnects. - The participant receives all missed updates
without duplicating operations.

**AC-08: Board Name Normalization** - Users enter the same name with
different capitalization or surrounding whitespace. - Both users join
the same board.

**AC-09: Server Recovery** - The application server restarts. - Existing
board data remains intact. - Participants can reconnect and resume
collaboration.

------------------------------------------------------------------------

## 10. Success Metrics

The initial product should be evaluated against:

  -----------------------------------------------------------------------
  Metric                              Desired Outcome
  ----------------------------------- -----------------------------------
  Board creation success rate         Above 99.5%

  Real-time synchronization latency   P95 under 200 ms

  Lost acknowledged operations        Zero

  Successful reconnection             Above 99% under recoverable network
                                      conditions

  Board restoration success           100% for successfully persisted
                                      data

  Concurrent editing conflicts        No silent data loss
  -----------------------------------------------------------------------

Instrumentation should capture connection failures, synchronization
latency, persistence failures, and board loading performance.

------------------------------------------------------------------------

## 11. Open Product and Engineering Decisions

The following decisions should be finalized during technical design:

1.  **Board naming:** Whether to support arbitrary names or enforce a
    minimum complexity requirement.
2.  **Board lifecycle:** Whether boards persist indefinitely or
    eventually expire.
3.  **Board size limits:** Maximum objects, drawing complexity, and
    storage per board.
4.  **Undo/redo semantics:** Whether undo affects only the initiating
    participant's operations or the shared document.
5.  **Concurrent editing:** How simultaneous modifications to the same
    object are resolved.
6.  **Canvas library:** Whether to use an existing whiteboard SDK or
    build a custom canvas.
7.  **Deployment:** Whether the real-time gateway needs dedicated
    infrastructure or can share the application runtime.

------------------------------------------------------------------------

## 12. Product Principles

1.  **Zero friction:** Joining a whiteboard should take seconds, without
    onboarding.
2.  **Shared by default:** A board name identifies a shared
    collaborative workspace.
3.  **Real-time by design:** Collaboration must feel instantaneous, not
    like periodically synchronized document editing.
4.  **Persistence by default:** Users should never have to explicitly
    save their work.
5.  **No silent data loss:** Concurrent editing and network
    interruptions must be handled safely.
6.  **Progressive complexity:** Keep the initial experience simple while
    allowing the platform to grow.
7.  **Technology should serve the experience:** Prefer proven libraries
    and synchronization mechanisms over unnecessary custom
    implementations.

------------------------------------------------------------------------

## 13. Product Identity

**Name:** Nook

**Tagline:** One name. One space. Everyone together.

**Positioning:** A simple, instant, shared space for visual
collaboration.

Nook should feel approachable and lightweight. The brand should
reinforce the idea of a small shared space that people can enter
together to think, sketch, and create.
