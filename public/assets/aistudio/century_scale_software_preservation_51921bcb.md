# Century-Scale Software Preservation Realities

---

## You

Conduct a rigorous investigation of patents, academic articles, reliable sources, and evaluate with critical skepticism an application designed to have easily deleted code so as to swap out/ deprecate, with the greater goal of digital preservation, small engineering team, maintainable for hundreds of years of continued relevance (web UI today, potential VR simulations in ten years, and whatever develops in the far future).

---

## AI Studio

Designing an application around **“easily deleted code”** to achieve **century-scale relevance, digital preservation, and cross-paradigm UI adaptability (Web → VR → unknown future)** with a **small engineering team** conflates two fundamentally different engineering horizons.

As a **5-to-15-year software architecture heuristic**, optimizing for easy deletion is sound. As a **century-scale digital preservation strategy**, however, the premise breaks down under scrutiny from archival science, human-computer interaction (HCI) research, patent prior art, and empirical software evolution studies. 

Over spans of hundreds of years, **applications do not survive—open data formats, protocols, and formal specifications do.** Attempting to make a single application codebase continuously adaptable across unknown technological epochs introduces severe architectural and economic risks, especially for a small team.

---

### 1. The Patent & Prior Art Landscape: Solved Mechanics, Unsolved Semantics

Decoupling business logic from presentation layers, hot-swapping modules, and incrementally deprecating user interfaces are heavily patented and commoditized concepts across enterprise computing. None of these inventions solve century-scale software survival:

* **Presentation-Layer & Logic Decoupling:** Decades of patents formalize separating core logic from interface rendering. For example, **WO2001075549A2** separates web portal presentation layers from underlying business components; **US8856087B2** defines the standard three-layer split (UI, business logic, data access); **US11406901B2** and **US20180052842A1** abstract application logic from presentation layers via virtual machines; and **US9795446B2** uses device-specific abstraction blocks to present a uniform interface to application logic across hardware input/output modalities.
* **Incremental Deprecation & Swapping:** **US9830132B2** (Box, Inc., *"Incremental user interface deployment and deprecation"*) explicitly addresses swapping out and deprecating UI configurations via layered "spoofing" and configuration routing. Conversely, numerous attempts at generalized runtime component swapping (such as USPTO App. 14/732,043, *"Dynamic replacement of software components"*) were abandoned or narrowly scoped to runtime patching.

**Critical Skepticism:** Notice what the patent record covers—and what it omits. Patents address *mechanical* decoupling within a stable hardware/OS era (e.g., swapping HTML/JS templates or enterprise service adapters). No patent solves **cross-paradigm semantic drift** (translating a 2D form-based workflow into a 3D physical VR simulation) or **ecosystem dependency rot** over decades.

---

### 2. "Easy to Delete" Code vs. The Laws of Software Entropy

The "easily deleted code" philosophy was popularized in modern engineering by *tef*’s essay *"Write code that is easy to delete, not easy to extend"* (2016), which builds on **David Parnas’s** foundational 1972 paper, *"On the Criteria To Be Used in Decomposing Systems into Modules"*. 
* **Where it succeeds:** Parnas demonstrated that systems should be modularized around **design decisions likely to change** (*information hiding*) rather than procedural flowcharts. *tef* extends this by noting that lines of code are liabilities, not assets; duplicating a small amount of logic locally is often safer than building a premature shared abstraction (excessive DRY) that tangles modules together and makes future deletion impossible.
* **Where it fails over long horizons:**
  1. **Parnas’s "Software Aging" (1994) & Lehman’s Laws:** In his 1994 ICSE paper, Parnas warned that software inevitably ages through two vectors: failure to adapt to shifting environments, and structural degradation caused by cumulative fixes. **Manny Lehman’s Second Law of Software Evolution** (*Increasing Complexity*) formalizes this: a system grows progressively more complex and disorganized unless disproportionate, explicit effort is continuously spent reducing complexity.
  2. **Hyrum’s Law:** Documented in *Software Engineering at Google* (Winters et al.), Hyrum’s Law states: *"With a sufficient number of users of an API, it does not matter what you promise in the contract: all observable behaviors of your system will be depended on by somebody"*. Even with strict interfaces designed for deletion, UIs and downstream workflows silently couple to undocumented timing, ordering, error states, and edge behaviors—turning "clean deletion" into cascading regressions.
  3. **Empirical Architectural Erosion:** Large-scale empirical studies of open-source software (e.g., Gopinath et al.; Li et al., 2021) show that teams systematically prioritize defect fixes and feature delivery over architectural refactoring. Once a codebase matures, structural cleanup stalls and design debt compounds. Furthermore, recent industry telemetry (DX Research, 2025) indicates that using AI code generation to churn out "disposable" modules accelerates code duplication by up to 8x, overwhelming human review capacity and hastening codebase rot.

---

### 3. The Century-Scale Preservation Fallacy: Applications vs. Information

Planning to keep an *application* maintainable and relevant for "hundreds of years" fundamentally misunderstands **digital preservation**.

* **OAIS (ISO 14721) & The Shifting Knowledge Base:** The international standard for digital preservation, the Open Archival Information System (OAIS), distinguishes between the digital bits (*Content Data Object*) and the **Representation Information** required to render and interpret those bits for a *Designated Community*. Crucially, OAIS assumes **neither the software nor the repository organization itself is permanent**—it explicitly requires planning for complete archival handover when organizations dissolve or funding stops.
* **Emulation vs. Migration (Rothenberg vs. Rosenthal):** In 1995, Jeff Rothenberg famously argued that **emulation** (encapsulating old software and hardware specs) was superior to file migration. Yet twenty years later, **David Rosenthal** (co-founder of LOCKSS) and museum studies demonstrated why **migration and simple open formats** won in practice:
  * Emulation does not preserve *adaptability* or *relevance*—it freezes an obsolete UI in amber inside an emulator that itself requires maintenance and faces copyright/EULA/DRM barriers.
  * Rosenthal’s economic analyses reveal that long-term preservation costs are dominated by **ingest (~50%) and ongoing curation/administration (~33%)**, while hardware/storage budgets grow far slower (~2%/yr) than data volume (~60%/yr). Software architectures that demand continuous engineering maintenance across centuries are economically unsustainable.
* **Source Code Is Not Self-Executing (Software Heritage):** Roberto Di Cosmo and Stefano Zacchiroli (*Software Heritage*, 2017) emphasize that preserving source code is vital because it encodes human-readable knowledge. However, keeping an application *runnable* requires preserving compilers, operating systems, network protocols, and third-party package ecosystems. Modern web and cloud stacks suffer dependency rot in **2 to 5 years**; expecting an active application codebase to survive 200+ years via incremental module swapping is unrealistic.
* **Pace Layering & Local-First Longevity:** Stewart Brand’s **Pace Layering** model (*How Buildings Learn*, 1994) argues that resilient, centuries-old systems separate fast-moving outer layers (fashion/interfaces) from slow-moving foundational layers (structure/governance/standards). Similarly, **Local-First Software** (Kleppmann et al., *Onward!* 2019) demonstrates that longevity requires decoupling user ownership and data from any specific runtime or server. Notably, the U.S. Library of Congress lists **SQLite**—an open, single-file, self-contained format—among its recommended long-term preservation formats, alongside plain text, open specifications, and backward-compatible standards.

---

### 4. The Cross-Paradigm UI Myth: Web Today → VR in 10 Years → Far Future

The assumption that you can cleanly "swap out" a Web UI for a VR simulation in 10 years—and then swap in an unknown future interface in 100 years—has been extensively tested and largely refuted in HCI research.

* **Lessons from MBUID & "Plastic" UIs:** Starting in the late 1980s and formalized in the **Cameleon Reference Framework** (Calvary et al., 2003) and the **W3C Model-Based User Interface (MBUI)** group, researchers attempted to define abstract, task-oriented UI models that could automatically generate concrete interfaces across desktop, mobile, voice, and 3D platforms.
* **Why Paradigm Shifts Break UI Abstractions:**
  1. **Web vs. VR Is Not a Skin Swap:** A 2D Web UI operates via asynchronous, request/response, text- and form-centric interactions on a flat viewport. A VR simulation requires **6-DoF spatial coordinates, physics and collision meshes, deterministic 60–120 Hz frame loops, continuous spatial state synchronization, and embodied affordances**. When researchers extended UI plasticity into 3D/VR (e.g., *3DPlasticToolkit*, Lacoche et al., 2019), transformations from abstract XML specifications (UsiXML) produced rigid 3D widgets with *"severely limited"* interaction capabilities.
  2. **The Lowest-Common-Denominator & Misfit Problem:** Recent critical evaluations of adaptive model-based UIs (Abrahão et al., 2021) highlight high risks of **misfit** (abstract models failing to capture true user needs in a new modality) and **user cognitive disruption**. Trying to design backend "ports" today that accommodate both a 2026 browser table and a 2036 VR simulation either produces a clumsy, unusable VR experience (a 2D form floating in 3D space) or forces spatial/temporal assumptions backward into your core domain model—destroying the very decoupling you tried to achieve.
  3. **Unknown Future Modalities:** You cannot design an abstraction interface for an interaction paradigm (e.g., brain-computer interfaces, autonomous AI agents, or ambient holographic computing) whose interaction primitives do not yet exist. 

---

### 5. The "Small Engineering Team" Constraint

Finally, there is an acute tension between **maximum swappability** and **small-team cognitive load**:

* **The Abstraction & Distribution Tax:** To make every piece of an application easily swappable and independently deletable, teams often reach for microservices, event buses, plugin registries, or heavy hexagonal/clean-architecture boilerplate. Empirical industry retrospectives—such as Segment’s consolidation of 140+ microservices back into a monolith, and Shopify’s enforcement of a **Modular Monolith** using Packwerk—show that small teams drown in the operational and cognitive overhead of distributed or over-abstracted systems.
* **Speculative Generality:** Writing speculative abstraction layers today for a hypothetical VR transition in 10 years consumes finite engineering bandwidth that a small team needs for immediate survival. If the product loses organizational viability in year 3 due to over-engineering, its 200-year architecture becomes irrelevant.

---

### 6. Constructive Synthesis: A Viable Architecture for Century-Scale Survival

If you apply critical skepticism to the original premise, the goal can still be achieved—**by inverting what you preserve and what you delete:**

| Dimension | Flawed Premise | Evidence-Backed Alternative |
| :--- | :--- | :--- |
| **What Survives 100+ Years** | A modular, evolving application codebase | **An OAIS-compliant Data & Schema Core** (open, self-describing formats like SQLite, JSON/RDF, UTF-8, or CRDT logs) |
| **Application & UI Strategy** | "Swap out" the UI adapter layer across Web → VR → Future | **Treat the entire client/UI—and even the app runtime—as disposable.** Plan to *delete and rewrite* the UI from scratch at each paradigm shift. |
| **5–15 Year Code Structure** | Heavy microservices or speculative MBUID abstraction layers | **Modular Monolith** with Parnas-style information hiding and a zero-dependency core (e.g., pure logic compiled to native/WASM). |
| **Preservation Mechanics** | Relying on live code maintainability alone | **Local-First ownership** (no proprietary cloud lock-in), permissive open-source licensing, **Software Heritage** archival snapshots, and explicit **Representation Information**. |

### Bottom Line
Do not try to engineer an immortal application with swappable future-proof UI plugs. **Build an immortal data model with minimal, formally documented invariants, and build disposable applications around it.** A small team *can* maintain a clean, modular monolith with local, easy-to-delete features for a decade; when VR or a 22nd-century paradigm arrives, the winning move isn't swapping a UI adapter—it is throwing away the old application entirely and reading the preserved, open-format data with a native, paradigm-appropriate system built from scratch.
