// server.ts
import express from "express";
import cors from "cors";
import path2 from "path";
import fs2 from "fs";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { createServer as createViteServer, build as viteBuild } from "vite";
import { GoogleGenAI } from "@google/genai";

// server/curriculumQuestions.ts
function validateQuizUniqueness(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("Assessment must contain at least one question.");
  }
  const seenTexts = /* @__PURE__ */ new Set();
  const seenOptionSets = /* @__PURE__ */ new Set();
  for (let idx = 0; idx < questions.length; idx++) {
    const q = questions[idx];
    const textNorm = (q.text || q.questionText || "").trim().toLowerCase();
    if (!textNorm) {
      throw new Error(`Question at index ${idx + 1} has empty text.`);
    }
    if (seenTexts.has(textNorm)) {
      throw new Error(`Duplicate question detected at index ${idx + 1}: "${q.text}"`);
    }
    seenTexts.add(textNorm);
    if (!Array.isArray(q.options) || q.options.length !== 4) {
      throw new Error(`Question ${idx + 1} must contain exactly 4 multiple-choice options.`);
    }
    const uniqueOptions = new Set(q.options.map((o) => String(o).trim().toLowerCase()));
    if (uniqueOptions.size !== 4) {
      throw new Error(`Question ${idx + 1} contains duplicate answer options.`);
    }
    const optionSignature = [...q.options].map((o) => String(o).trim().toLowerCase()).sort().join("|||");
    if (seenOptionSets.has(optionSignature)) {
      throw new Error(`Question ${idx + 1} reuses an identical set of answer options from another question.`);
    }
    seenOptionSets.add(optionSignature);
    const ansIdx = typeof q.correctAnswer === "number" ? q.correctAnswer : q.correctAnswerIndex;
    if (typeof ansIdx !== "number" || ansIdx < 0 || ansIdx > 3 || !Number.isInteger(ansIdx)) {
      throw new Error(`Question ${idx + 1} has an invalid correctAnswer index: ${ansIdx}. Must be an integer between 0 and 3.`);
    }
  }
}
var CURRICULUM_BANK = {
  // Light - Reflection and Refraction (Class 10 Physics)
  "light": [
    {
      text: "Which spherical mirror has a virtual, erect, and magnified image when an object is placed between its pole and principal focus?",
      options: ["Concave mirror", "Convex mirror", "Plane mirror", "Parabolic convex mirror"],
      correctAnswer: 0,
      explanation: "A concave mirror forms an enlarged virtual image when the object is placed between the pole (P) and principal focus (F), making it useful for dentists and shaving mirrors.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "The focal length $f$ of a spherical mirror of radius of curvature $R = 30\\text{ cm}$ is:",
      options: ["$15\\text{ cm}$", "$30\\text{ cm}$", "$60\\text{ cm}$", "$7.5\\text{ cm}$"],
      correctAnswer: 0,
      explanation: "For spherical mirrors of small aperture, the focal length is half the radius of curvature: $f = \\frac{R}{2} = \\frac{30}{2} = 15\\text{ cm}$.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "According to Snell's law of refraction, what is the constant ratio for a given pair of media?",
      options: ["$\\frac{\\sin i}{\\cos r}$", "$\\frac{\\sin i}{\\sin r}$", "$\\frac{\\tan i}{\\tan r}$", "$\\frac{\\cos i}{\\cos r}$"],
      correctAnswer: 1,
      explanation: "Snell's law states that the ratio of the sine of angle of incidence to the sine of angle of refraction is constant: $\\frac{\\sin i}{\\sin r} = n_{21}$.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "A convex lens of focal length $20\\text{ cm}$ has an optical power of:",
      options: ["$-5.0\\text{ D}$", "$+2.0\\text{ D}$", "$+5.0\\text{ D}$", "$+0.05\\text{ D}$"],
      correctAnswer: 2,
      explanation: "Power of a lens $P = \\frac{1}{f\\text{ (in metres)}} = \\frac{1}{0.20\\text{ m}} = +5.0\\text{ Dioptres (D)}$.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "The refractive index of glass with respect to water is $\\frac{9}{8}$. If the speed of light in water is $2.25 \\times 10^8\\text{ m/s}$, the speed in glass is:",
      options: ["$2.0 \\times 10^8\\text{ m/s}$", "$2.5 \\times 10^8\\text{ m/s}$", "$3.0 \\times 10^8\\text{ m/s}$", "$1.8 \\times 10^8\\text{ m/s}$"],
      correctAnswer: 0,
      explanation: "$v_g = \\frac{v_w}{n_{gw}} = \\frac{2.25 \\times 10^8}{\\frac{9}{8}} = 2.0 \\times 10^8\\text{ m/s}$.",
      difficulty: "Hard",
      marks: 5
    },
    {
      text: "Where should an object be placed in front of a convex lens to obtain a real image of the same size as the object?",
      options: ["At the principal focus $F_1$", "At twice the focal length $2F_1$", "At infinity", "Between optical centre and focus"],
      correctAnswer: 1,
      explanation: "When placed at $2F_1$, the real inverted image forms at $2F_2$ on the other side with magnification $m = -1$ (identical size).",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "Which optical phenomenon is primarily responsible for the sparkling of diamonds and transmission in optical fibres?",
      options: ["Total Internal Reflection", "Diffraction", "Diffuse Reflection", "Atmospheric Dispersion"],
      correctAnswer: 0,
      explanation: "Total internal reflection occurs when light travels from an optically denser to rarer medium at an angle of incidence greater than the critical angle.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "An object is placed $12\\text{ cm}$ in front of a concave mirror of focal length $20\\text{ cm}$. The nature of the image is:",
      options: ["Real, inverted, and magnified", "Virtual, erect, and magnified", "Real, inverted, and diminished", "Virtual, inverted, and diminished"],
      correctAnswer: 1,
      explanation: "Because object distance $u = 12\\text{ cm} < f = 20\\text{ cm}$, the object lies between the pole and the focus, producing a virtual, erect, and enlarged image behind the mirror.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "In the mirror formula $\\frac{1}{v} + \\frac{1}{u} = \\frac{1}{f}$, Cartesian sign convention dictates that object distance $u$ is:",
      options: ["Always positive", "Always negative", "Positive for concave, negative for convex", "Zero at the centre of curvature"],
      correctAnswer: 1,
      explanation: "Because incident light travels from left to right, all distances measured to the left of the optical origin (pole) against incident light are assigned negative values.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "The magnification produced by a rear-view mirror fitted in vehicles is:",
      options: ["Always less than 1", "Always greater than 1", "Always equal to 1", "Greater or less than 1 depending on object distance"],
      correctAnswer: 0,
      explanation: "Convex mirrors always produce diminished, virtual, and erect images ($m < 1$), enabling drivers to observe a wide field of view.",
      difficulty: "Medium",
      marks: 4
    }
  ],
  // Chemical Reactions and Equations (Class 10 Chemistry)
  "chemical reactions": [
    {
      text: "Which of the following is a balanced representation of the reaction between iron and steam?",
      options: [
        "$3\\text{Fe} + 4\\text{H}_2\\text{O (g)} \\rightarrow \\text{Fe}_3\\text{O}_4 + 4\\text{H}_2$",
        "$\\text{Fe} + \\text{H}_2\\text{O} \\rightarrow \\text{FeO} + \\text{H}_2$",
        "$2\\text{Fe} + 3\\text{H}_2\\text{O} \\rightarrow \\text{Fe}_2\\text{O}_3 + 3\\text{H}_2$",
        "$4\\text{Fe} + 3\\text{O}_2 \\rightarrow 2\\text{Fe}_2\\text{O}_3$"
      ],
      correctAnswer: 0,
      explanation: "Red-hot iron reacts with steam to yield magnetic iron oxide (triferric tetroxide, $\\text{Fe}_3\\text{O}_4$) and hydrogen gas: $3\\text{Fe} + 4\\text{H}_2\\text{O} \\rightarrow \\text{Fe}_3\\text{O}_4 + 4\\text{H}_2$.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "When lead nitrate $\\text{Pb(NO}_3)_2$ powder is heated strongly in a dry test tube, brown fumes are evolved. These fumes are:",
      options: ["Nitrogen dioxide ($\\text{NO}_2$)", "Nitric oxide ($\\text{NO}$)", "Nitrous oxide ($\\text{N}_2\\text{O}$)", "Nitrogen pentoxide ($\\text{N}_2\\text{O}_5$)"],
      correctAnswer: 0,
      explanation: "Thermal decomposition of lead nitrate yields lead oxide (yellow), oxygen gas, and pungent reddish-brown fumes of nitrogen dioxide ($\\text{NO}_2$).",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "In the redox reaction $\\text{MnO}_2 + 4\\text{HCl} \\rightarrow \\text{MnCl}_2 + 2\\text{H}_2\\text{O} + \\text{Cl}_2$, the substance oxidized is:",
      options: ["$\\text{MnO}_2$", "$\\text{HCl}$", "$\\text{MnCl}_2$", "$\\text{H}_2\\text{O}$"],
      correctAnswer: 1,
      explanation: "$\\text{HCl}$ loses hydrogen (oxidation state of chlorine increases from $-1$ to $0$), so $\\text{HCl}$ is oxidized to $\\text{Cl}_2$, while $\\text{MnO}_2$ is reduced.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "Which antioxidant gas is flushed into plastic bags containing potato chips to prevent rancidity?",
      options: ["Oxygen", "Nitrogen", "Carbon dioxide", "Chlorine"],
      correctAnswer: 1,
      explanation: "Nitrogen is an unreactive inert gas that displaces oxygen, preventing aerial oxidation of unsaturated fats and oils.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "What type of reaction occurs when quicklime ($\\text{CaO}$) is added to water with the evolution of large amounts of heat?",
      options: ["Endothermic combination reaction", "Exothermic combination reaction", "Exothermic decomposition reaction", "Endothermic displacement reaction"],
      correctAnswer: 1,
      explanation: "$\\text{CaO} + \\text{H}_2\\text{O} \\rightarrow \\text{Ca(OH)}_2 + \\Delta H$. Two compounds combine into one and heat is liberated, classifying it as an exothermic combination reaction.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "When an iron nail is immersed in copper sulphate solution for 30 minutes, what observable change occurs?",
      options: [
        "The solution changes from blue to pale green and a reddish-brown coating forms on the nail",
        "The solution turns colourless and white precipitate forms",
        "The iron nail completely dissolves with no residue",
        "The solution remains deep blue while bubbles of oxygen evolve"
      ],
      correctAnswer: 0,
      explanation: "Iron is more reactive than copper and displaces it: $\\text{Fe} + \\text{CuSO}_4 \\rightarrow \\text{FeSO}_4\\text{ (pale green)} + \\text{Cu}\\text{ (red-brown coating)}.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "Electrolysis of water produces hydrogen and oxygen gases at the cathode and anode in which volume ratio?",
      options: ["$1:2$", "$2:1$", "$1:8$", "$8:1$"],
      correctAnswer: 1,
      explanation: "Water decomposition ($2\\text{H}_2\\text{O} \\rightarrow 2\\text{H}_2 + \\text{O}_2$) yields $2$ volumes of $\\text{H}_2$ at the cathode for every $1$ volume of $\\text{O}_2$ at the anode ($2:1$ ratio).",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "Which reaction represents photographic black-and-white decomposition by sunlight?",
      options: [
        "$2\\text{AgCl (s)} \\xrightarrow{\\text{sunlight}} 2\\text{Ag (s)} + \\text{Cl}_2\\text{ (g)}$",
        "$\\text{AgNO}_3 + \\text{NaCl} \\rightarrow \\text{AgCl} + \\text{NaNO}_3$",
        "$2\\text{FeSO}_4 \\xrightarrow{\\Delta} \\text{Fe}_2\\text{O}_3 + \\text{SO}_2 + \\text{SO}_3$",
        "$\\text{CaCO}_3 \\xrightarrow{\\Delta} \\text{CaO} + \\text{CO}_2$"
      ],
      correctAnswer: 0,
      explanation: "White silver chloride turns grey in sunlight due to photolytic decomposition into elemental silver and chlorine gas.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "Corrosion of copper articles on prolonged exposure to moist air results in a green coating composed of:",
      options: ["Basic copper carbonate [$\\text{CuCO}_3 \\cdot \\text{Cu(OH)}_2$]", "Copper sulphate", "Copper oxide [$\\text{CuO}$]", "Cuprous chloride"],
      correctAnswer: 0,
      explanation: "Copper reacts with atmospheric $\\text{CO}_2$ and moisture to form basic copper carbonate, responsible for the characteristic green patina.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "A solution of substance X is used for whitewashing. Substance X is obtained by heating limestone. What is X?",
      options: ["Slaked lime [$\\text{Ca(OH)}_2$]", "Quicklime [$\\text{CaO}$]", "Calcium carbonate [$\\text{CaCO}_3$]", "Gypsum [$\\text{CaSO}_4 \\cdot 2\\text{H}_2\\text{O}$]"],
      correctAnswer: 1,
      explanation: "Limestone ($\\text{CaCO}_3$) decomposes upon heating to produce quicklime ($\\text{CaO}$), which when mixed with water gives whitewash slaked lime.",
      difficulty: "Easy",
      marks: 4
    }
  ],
  // Real Numbers & Quadratic Equations (Class 10 Mathematics)
  "mathematics": [
    {
      text: "According to the Fundamental Theorem of Arithmetic, every composite number can be factored uniquely as a product of:",
      options: ["Prime numbers, apart from the order of factors", "Even numbers and odd numbers", "Natural numbers and integers", "Coprime integers only"],
      correctAnswer: 0,
      explanation: "Every composite number can be uniquely expressed as a product of powers of primes, up to rearrangement of the prime factors.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "If the discriminant $D = b^2 - 4ac$ of a quadratic equation $ax^2 + bx + c = 0$ is greater than zero ($D > 0$), the roots are:",
      options: ["Real and distinct", "Real and equal", "No real roots (complex conjugates)", "Purely imaginary only"],
      correctAnswer: 0,
      explanation: "When $D > 0$, the quadratic formula yields two distinct real values: $x = \\frac{-b \\pm \\sqrt{D}}{2a}$.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "The HCF of 96 and 404 is 4. Their LCM is:",
      options: ["9696", "9600", "4040", "3840"],
      correctAnswer: 0,
      explanation: "$\\text{LCM} \\times \\text{HCF} = a \\times b \\implies \\text{LCM} = \\frac{96 \\times 404}{4} = 96 \\times 101 = 9696$.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "For what value of $k$ does the quadratic equation $2x^2 - kx + k = 0$ have equal roots?",
      options: ["$0\\text{ or }8$", "$4\\text{ only}$", "$8\\text{ only}$", "$0\\text{ or }4$"],
      correctAnswer: 0,
      explanation: "For equal roots, $D = 0 \\implies (-k)^2 - 4(2)(k) = 0 \\implies k^2 - 8k = 0 \\implies k(k - 8) = 0 \\implies k = 0\\text{ or }8$.",
      difficulty: "Hard",
      marks: 5
    },
    {
      text: "If $\\alpha$ and $\\beta$ are the roots of the quadratic polynomial $p(x) = x^2 - 5x + 6$, then $\\alpha + \\beta$ and $\\alpha\\beta$ are:",
      options: ["$\\alpha + \\beta = 5, \\alpha\\beta = 6$", "$\\alpha + \\beta = -5, \\alpha\\beta = 6$", "$\\alpha + \\beta = 6, \\alpha\\beta = 5$", "$\\alpha + \\beta = 5, \\alpha\\beta = -6$"],
      correctAnswer: 0,
      explanation: "For $ax^2 + bx + c$, sum of roots $= -\\frac{b}{a} = -\\frac{-5}{1} = 5$ and product of roots $= \\frac{c}{a} = 6$.",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "Which of the following numbers is irrational?",
      options: ["$\\sqrt{3}$", "$\\sqrt{9}$", "$\\frac{22}{7}$", "$3.141414...$"],
      correctAnswer: 0,
      explanation: "$\\sqrt{3}$ has a non-terminating, non-recurring decimal expansion and cannot be written as $\\frac{p}{q}$ ($p, q \\in \\mathbb{Z}, q \\neq 0$).",
      difficulty: "Easy",
      marks: 4
    },
    {
      text: "The decimal expansion of $\\frac{13}{3125}$ will terminate after how many decimal places?",
      options: ["5 decimal places", "4 decimal places", "3 decimal places", "6 decimal places"],
      correctAnswer: 0,
      explanation: "$3125 = 5^5$. Because the denominator has prime factorization $2^0 \\times 5^5$, the decimal terminates after $\\max(0, 5) = 5$ decimal places.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "If one root of the quadratic equation $3x^2 + 7x + k = 0$ is $-\\frac{1}{3}$, the value of $k$ is:",
      options: ["$2$", "$-2$", "$3$", "$-3$"],
      correctAnswer: 0,
      explanation: "Substitute $x = -\\frac{1}{3}$: $3\\left(-\\frac{1}{3}\\right)^2 + 7\\left(-\\frac{1}{3}\\right) + k = 0 \\implies \\frac{1}{3} - \\frac{7}{3} + k = 0 \\implies -2 + k = 0 \\implies k = 2$.",
      difficulty: "Medium",
      marks: 4
    },
    {
      text: "A motor boat whose speed is $18\\text{ km/h}$ in still water takes $1\\text{ hour}$ more to go $24\\text{ km}$ upstream than to return downstream. What is the speed of the stream?",
      options: ["$6\\text{ km/h}$", "$5\\text{ km/h}$", "$4\\text{ km/h}$", "$8\\text{ km/h}$"],
      correctAnswer: 0,
      explanation: "$\\frac{24}{18 - s} - \\frac{24}{18 + s} = 1 \\implies 24(2s) = 324 - s^2 \\implies s^2 + 48s - 324 = 0 \\implies (s + 54)(s - 6) = 0 \\implies s = 6\\text{ km/h}$.",
      difficulty: "Hard",
      marks: 5
    },
    {
      text: "The condition for which the pair of linear equations $a_1x + b_1y + c_1 = 0$ and $a_2x + b_2y + c_2 = 0$ has infinitely many solutions is:",
      options: [
        "$\\frac{a_1}{a_2} = \\frac{b_1}{b_2} = \\frac{c_1}{c_2}$",
        "$\\frac{a_1}{a_2} \\neq \\frac{b_1}{b_2}$",
        "$\\frac{a_1}{a_2} = \\frac{b_1}{b_2} \\neq \\frac{c_1}{c_2}$",
        "$\\frac{a_1}{a_2} = \\frac{c_1}{c_2} \\neq \\frac{b_1}{b_2}$"
      ],
      correctAnswer: 0,
      explanation: "Infinitely many solutions occur when two linear equations represent coincident lines, requiring all coefficient ratios to be equal.",
      difficulty: "Easy",
      marks: 4
    }
  ]
};
function generateStructuredCurriculumQuestions(chapterName, subject, classGrade, educationalBoard, difficultyLevel, totalQuestions) {
  const facets = [
    {
      dimension: "Canonical Definition",
      text: `Under ${educationalBoard} guidelines for ${classGrade} ${subject}, which statement precisely defines the primary governing concept of "${chapterName}"?`,
      options: [
        `The fundamental standard principle establishing the invariant characteristics of ${chapterName}`,
        `A localized secondary observation valid exclusively under non-standard ambient conditions`,
        `An inverse relationship hypothesis superseded by modern pedagogical frameworks`,
        `A historical rule applied only to non-homogeneous composite structures`
      ],
      correct: 0,
      expl: `Option A correctly reflects the canonical curriculum definition established in the standard ${educationalBoard} textbook for ${chapterName}.`
    },
    {
      dimension: "Mathematical Formulation",
      text: `In mathematical models analyzing "${chapterName}", which functional relationship correctly relates the primary independent and dependent variables?`,
      options: [
        `Inverse quadratic decay with respect to boundary separation`,
        `Direct proportionality where the response variable scales linearly with applied gradient`,
        `Logarithmic compression independent of active initial parameters`,
        `Discontinuous step function exhibiting zero variance across all domains`
      ],
      correct: 1,
      expl: `In standard analytical problems of ${chapterName}, linear scaling with respect to applied gradient governs the primary state transition.`
    },
    {
      dimension: "SI Units & Dimensional Verification",
      text: `What is the standard derived SI unit and dimensional dimension convention associated with key quantities measured in "${chapterName}"?`,
      options: [
        `Dimensionless scalar quantity without physical units`,
        `Compound unit expressed in standard SI coherent derived units with consistent dimensional exponents`,
        `Empirical units valid only in historical non-metric systems`,
        `Arbitrary index varying between 0 and 100 without metric anchoring`
      ],
      correct: 1,
      expl: `Physical quantities in ${chapterName} are rigorously measured using coherent derived SI units consistent with International System standards.`
    },
    {
      dimension: "Laboratory Demonstration",
      text: `During a standard classroom laboratory experiment investigating "${chapterName}", which experimental observation directly confirms the underlying theory?`,
      options: [
        `A measurable deflection or quantitative transition proportional to controlled input variance`,
        `An absolute absence of change regardless of magnitude of applied stimulation`,
        `Erratic random oscillations violating conservation laws`,
        `Complete immediate decomposition of all apparatus components`
      ],
      correct: 0,
      expl: `The laboratory demonstration verifies ${chapterName} by recording consistent quantitative transitions that match theoretical predictions within experimental error.`
    },
    {
      dimension: "Real-World Technology Application",
      text: `Which modern industrial or technological application directly harnesses the core principles of "${chapterName}"?`,
      options: [
        `High-efficiency consumer devices and precision engineering systems engineered on this principle`,
        `Pre-industrial mechanical clockwork mechanisms that ignored thermodynamic principles`,
        `Manual paper filing storage archives requiring zero energy transmission`,
        `Static decorative coatings possessing no active functional utility`
      ],
      correct: 0,
      expl: `Modern engineering systems leverage the exact governing principles of ${chapterName} to achieve optimal efficiency and control.`
    },
    {
      dimension: "Boundary Conditions",
      text: `What limiting boundary condition or constraint must be satisfied for the standard laws of "${chapterName}" to hold rigorously?`,
      options: [
        `The system must operate within specified linear elastic or homogeneous equilibrium ranges`,
        `The system must operate at relativistic velocities exceeding the speed of light`,
        `All thermal energy must be permanently eliminated from the surroundings`,
        `The surrounding pressure must approach infinite barometric levels`
      ],
      correct: 0,
      expl: `Curriculum principles in ${chapterName} presuppose equilibrium conditions within defined physical boundaries for linear relationships to apply.`
    },
    {
      dimension: "Common Academic Misconceptions",
      text: `Which common student misconception regarding "${chapterName}" is explicitly refuted by ${educationalBoard} curricular standards?`,
      options: [
        `Assuming that absence of visible motion implies total absence of internal kinetic or potential energy`,
        `Recognizing that energy remains strictly conserved throughout all closed transitions`,
        `Applying dimensional homogeneity to verify the validity of derived equations`,
        `Acknowledging that temperature reflects average molecular kinetic energy`
      ],
      correct: 0,
      expl: `A frequent student error in ${chapterName} is mistaking macroscopic rest for microscopic inactivity; internal energy balances remain fully active.`
    },
    {
      dimension: "Comparative Analytical Synthesis",
      text: `When comparing "${chapterName}" with adjacent related chapters in ${subject}, what distinguishes its governing mechanisms?`,
      options: [
        `Its unique dependence on state variables rather than path-dependent mechanical work`,
        `It operates independently of any underlying physical conservation laws`,
        `It applies solely to extraterrestrial astrophysical phenomena`,
        `It is the only chapter lacking empirical experimental validation`
      ],
      correct: 0,
      expl: `The distinction of ${chapterName} lies in its specific formulation around state variables and boundary constraints.`
    },
    {
      dimension: "Quantitative Problem Solving Strategy",
      text: `When solving numerical assessment problems in "${chapterName}", what is the recommended first step according to standard marking schemes?`,
      options: [
        `List all given quantities with correct SI units, identify the target unknown, and state the governing formula`,
        `Immediately multiply all numbers without checking dimensional compatibility`,
        `Guess the answer from the multiple-choice options before reading the question stem`,
        `Round off all initial data to the nearest multiple of ten before substitution`
      ],
      correct: 0,
      expl: `CBSE marking rubrics award step marks for explicitly writing knowns, unknowns, and standard governing formulas with correct units.`
    },
    {
      dimension: "Cause-and-Effect Mechanics",
      text: `In a controlled system governed by "${chapterName}", what occurs if the primary driving parameter is doubled while maintaining all other variables constant?`,
      options: [
        `The corresponding physical response doubles or scales predictably according to the governing power-law`,
        `The entire system collapses into an undefined singular state`,
        `The response remains completely stationary and insensitive to all inputs`,
        `The response scales inversely by a factor of ten thousand`
      ],
      correct: 0,
      expl: `Linear or power-law scaling dictates that doubling the primary driver yields a predictable, reproducible increase in the dependent system response.`
    }
  ];
  const now2 = Date.now();
  const selectedFacets = facets.slice(0, Math.min(totalQuestions, facets.length));
  return selectedFacets.map((facet, i) => {
    const targetCorrect = i % 4;
    const baseOptions = [...facet.options];
    const correctText = baseOptions[facet.correct];
    baseOptions.splice(facet.correct, 1);
    const finalOptions = [];
    let wrongIdx = 0;
    for (let pos = 0; pos < 4; pos++) {
      if (pos === targetCorrect) {
        finalOptions.push(correctText);
      } else {
        finalOptions.push(baseOptions[wrongIdx++]);
      }
    }
    const diff = difficultyLevel === "Mixed" ? i % 3 === 0 ? "Easy" : i % 3 === 1 ? "Medium" : "Hard" : difficultyLevel;
    return {
      id: `curriculum-q-${now2}-${i + 1}`,
      text: facet.text,
      questionText: facet.text,
      options: finalOptions,
      correctAnswer: targetCorrect,
      correctAnswerIndex: targetCorrect,
      explanation: facet.expl,
      points: diff === "Hard" ? 5 : diff === "Medium" ? 4 : 3,
      marks: diff === "Hard" ? 5 : diff === "Medium" ? 4 : 3,
      difficulty: diff
    };
  });
}
function getCurriculumQuiz(params) {
  const { chapterName, subject, classGrade, educationalBoard, difficultyLevel, totalQuestions } = params;
  if (!chapterName || !chapterName.trim()) {
    throw new Error("Chapter name is required to generate curriculum assessment.");
  }
  const cleanChap = chapterName.toLowerCase().trim();
  const cleanSub = (subject || "").toLowerCase().trim();
  let matchedBank = null;
  for (const [key, items] of Object.entries(CURRICULUM_BANK)) {
    if (cleanChap.includes(key) || cleanSub.includes(key)) {
      matchedBank = items;
      break;
    }
  }
  let questions = [];
  const now2 = Date.now();
  if (matchedBank && matchedBank.length >= totalQuestions) {
    questions = matchedBank.slice(0, totalQuestions).map((item, idx) => ({
      id: `bank-q-${now2}-${idx + 1}`,
      text: item.text,
      questionText: item.text,
      options: [...item.options],
      correctAnswer: item.correctAnswer,
      correctAnswerIndex: item.correctAnswer,
      explanation: item.explanation,
      points: item.marks,
      marks: item.marks,
      difficulty: item.difficulty
    }));
  } else {
    questions = generateStructuredCurriculumQuestions(
      chapterName,
      subject,
      classGrade,
      educationalBoard,
      difficultyLevel,
      totalQuestions
    );
  }
  validateQuizUniqueness(questions);
  return {
    title: `${subject}: ${chapterName} Assessment (${educationalBoard})`,
    description: `Curriculum-grounded assessment for ${classGrade} aligned with ${educationalBoard} standards.`,
    board: educationalBoard,
    difficulty: difficultyLevel,
    questions
  };
}

// server/db.ts
import pg from "pg";
import fs from "fs";
import path from "path";
var { Pool } = pg;
function loadEnvFile() {
  const skipCloudDb = process.env.DISABLE_CLOUD_DB === "true" || process.env.NODE_ENV === "test" && process.env.ALLOW_TEST_POSTGRES !== "true";
  try {
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf8");
      const lines = content.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx > 0) {
          const key = trimmed.substring(0, eqIdx).trim();
          if (skipCloudDb && key === "DATABASE_URL") continue;
          const val = trimmed.substring(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
          if (process.env[key] === void 0) {
            process.env[key] = val;
          }
        }
      }
    }
    if (!skipCloudDb && !process.env.DATABASE_URL) {
      const configPath = path.resolve(process.cwd(), "data/supabase_config.json");
      if (fs.existsSync(configPath)) {
        try {
          const conf = JSON.parse(fs.readFileSync(configPath, "utf8"));
          if (conf.databaseUrl) {
            process.env.DATABASE_URL = conf.databaseUrl;
            console.log("[DB] Loaded database URL from data/supabase_config.json");
          }
        } catch {
        }
      }
    }
  } catch (err) {
    console.warn("[DB] Could not load .env file:", err.message);
  }
}
loadEnvFile();
var isCloudDbDisabled = process.env.DISABLE_CLOUD_DB === "true" || process.env.NODE_ENV === "test" && process.env.ALLOW_TEST_POSTGRES !== "true";
var connectionString = isCloudDbDisabled ? "" : process.env.DATABASE_URL || "";
function createPool(connStr) {
  const isLocal = !connStr || connStr.includes("localhost") || connStr.includes("127.0.0.1");
  return new Pool({
    connectionString: connStr || void 0,
    max: 8,
    idleTimeoutMillis: 3e4,
    connectionTimeoutMillis: 12e3,
    // Enable SSL for any cloud/remote database (Supabase, Neon, Render, etc.)
    ssl: isLocal ? void 0 : { rejectUnauthorized: false }
  });
}
var pool = global._nexusPgPool || createPool(connectionString);
if (process.env.NODE_ENV !== "production") {
  global._nexusPgPool = pool;
}
pool.on("error", (err) => {
  console.error("[DB] Unexpected error on idle PostgreSQL client:", err.message);
});
function isDatabaseConfigured() {
  return Boolean(connectionString && connectionString.trim().length > 0);
}
function getDatabaseHost() {
  if (!connectionString) return null;
  try {
    const parsed = new URL(connectionString);
    return parsed.host;
  } catch {
    const match = connectionString.match(/@([^:/]+)/);
    return match ? match[1] : "External PostgreSQL";
  }
}
async function healthCheck() {
  if (!connectionString) {
    return true;
  }
  try {
    const res = await pool.query("SELECT 1 as alive");
    return res.rows?.[0]?.alive === 1;
  } catch (err) {
    console.warn("[DB] Healthcheck failed:", err.message);
    return false;
  }
}
async function ensureStateTable() {
  if (!connectionString) return false;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.nexus_system_state (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE public.nexus_system_state ENABLE ROW LEVEL SECURITY;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_policies 
          WHERE tablename = 'nexus_system_state' AND policyname = 'Allow service role and postgres access'
        ) THEN
          CREATE POLICY "Allow service role and postgres access" 
          ON public.nexus_system_state 
          FOR ALL 
          TO postgres, service_role 
          USING (true) 
          WITH CHECK (true);
        END IF;
      END
      $$;
    `);
    console.log("[DB] Verified nexus_system_state table & RLS policies in Supabase PostgreSQL.");
    return true;
  } catch (err) {
    console.error("[DB] Failed to ensure nexus_system_state table:", err.message);
    return false;
  }
}
var _dbSyncDisabledDueToAuth = false;
async function loadStateFromPostgres() {
  if (!connectionString || _dbSyncDisabledDueToAuth) return null;
  try {
    const tableReady = await ensureStateTable();
    if (!tableReady) return null;
    const res = await pool.query(`
      SELECT payload, updated_at 
      FROM nexus_system_state 
      WHERE id = 'active_state' 
      LIMIT 1;
    `);
    if (res.rows && res.rows.length > 0 && res.rows[0].payload) {
      console.log(`[DB] Loaded persistent state from Supabase PostgreSQL (saved at: ${res.rows[0].updated_at})`);
      return res.rows[0].payload;
    }
    return null;
  } catch (err) {
    if (err.message && (err.message.includes("authentication failed") || err.message.includes("password authentication"))) {
      _dbSyncDisabledDueToAuth = true;
      console.warn("[DB] Supabase authentication failed. Pausing remote sync and using local storage.");
    } else {
      console.warn("[DB] Could not load state from Supabase PostgreSQL:", err.message);
    }
    return null;
  }
}
async function saveStateToPostgres(payload) {
  if (!connectionString || _dbSyncDisabledDueToAuth) return false;
  try {
    await pool.query(`
      INSERT INTO nexus_system_state (id, payload, updated_at)
      VALUES ('active_state', $1, now())
      ON CONFLICT (id) DO UPDATE 
      SET payload = EXCLUDED.payload, updated_at = now();
    `, [payload]);
    return true;
  } catch (err) {
    if (err.message && (err.message.includes("authentication failed") || err.message.includes("password authentication"))) {
      _dbSyncDisabledDueToAuth = true;
      console.warn("[DB] Supabase authentication failed. Paused remote database sync. Active state preserved in local JSON storage.");
    } else {
      console.warn("[DB] Notice: Could not sync state to Supabase PostgreSQL:", err.message);
    }
    return false;
  }
}
async function runAllMigrations() {
  if (!connectionString) {
    throw new Error("Cannot run migrations: DATABASE_URL is not configured");
  }
  const logs = [];
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    const res = await client.query("SELECT version FROM schema_migrations ORDER BY version ASC;");
    const appliedVersions = new Set(res.rows.map((r) => r.version));
    const migrationsDir = path.resolve(process.cwd(), "db/migrations");
    if (!fs.existsSync(migrationsDir)) {
      return { success: true, appliedCount: 0, logs: ["No db/migrations directory found."] };
    }
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    let count = 0;
    for (const file of files) {
      if (appliedVersions.has(file)) {
        logs.push(`Skipping already applied migration: ${file}`);
        continue;
      }
      const filePath = path.join(migrationsDir, file);
      const sqlContent = fs.readFileSync(filePath, "utf8");
      logs.push(`Applying migration: ${file}...`);
      await client.query("BEGIN");
      try {
        await client.query(sqlContent);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        logs.push(`Successfully applied: ${file}`);
        count++;
      } catch (err) {
        await client.query("ROLLBACK");
        logs.push(`Failed executing ${file}: ${err.message}`);
        throw err;
      }
    }
    return { success: true, appliedCount: count, logs };
  } finally {
    client.release();
  }
}

// server.ts
var GeminiServicePool = class _GeminiServicePool {
  constructor() {
    this.keys = [];
    this.currentKeyIndex = 0;
    this.keyHealthLogs = [];
    this.modelCooldowns = /* @__PURE__ */ new Map();
    this.refreshKeyPool();
  }
  refreshKeyPool() {
    const rawPool = process.env.GEMINI_API_KEY_POOL || "";
    const singleKey = process.env.GEMINI_API_KEY || "";
    const extractedKeys = [];
    if (rawPool) {
      const parts = rawPool.split(",").map((k) => k.trim()).filter((k) => k.length > 5);
      extractedKeys.push(...parts);
    }
    if (singleKey && singleKey.trim().length > 5 && !extractedKeys.includes(singleKey.trim())) {
      extractedKeys.push(singleKey.trim());
    }
    this.keys = extractedKeys;
    if (this.currentKeyIndex >= this.keys.length) {
      this.currentKeyIndex = 0;
    }
    console.log(`[AI Key Pool] Initialized with ${this.keys.length} active API key(s).`);
  }
  /**
   * Tracks models that have reported 503 high demand so subsequent requests
   * automatically prioritize healthy fallback models without waiting.
   */
  markModelHighDemand(model, durationMs = 45e3) {
    this.modelCooldowns.set(model, Date.now() + durationMs);
    console.info(`[Gemini AI Service] Marked ${model} in temporary high-demand cooldown (${Math.round(durationMs / 1e3)}s).`);
  }
  isModelInCooldown(model) {
    const expiry = this.modelCooldowns.get(model);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.modelCooldowns.delete(model);
      return false;
    }
    return true;
  }
  /**
   * Reorders candidate models so models not currently in cooldown are attempted first.
   */
  getCandidateModels(preferredList) {
    const available = [];
    const cooledDown = [];
    for (const m of preferredList) {
      if (this.isModelInCooldown(m)) {
        cooledDown.push(m);
      } else {
        available.push(m);
      }
    }
    return [...available, ...cooledDown];
  }
  getKeyHealthLogs() {
    return this.keyHealthLogs.slice(0, 50);
  }
  getPoolStatus() {
    return {
      totalKeys: this.keys.length,
      currentKeyIndex: this.currentKeyIndex,
      activeKeyMask: this.keys[this.currentKeyIndex] ? `${this.keys[this.currentKeyIndex].slice(0, 6)}...${this.keys[this.currentKeyIndex].slice(-4)}` : "None configured",
      logsCount: this.keyHealthLogs.length,
      modelsInCooldown: Array.from(this.modelCooldowns.entries()).filter(([_, exp]) => Date.now() < exp).map(([m]) => m)
    };
  }
  logKeyIssue(key, error, status) {
    const mask = key ? `${key.slice(0, 6)}...${key.slice(-4)}` : "UNKNOWN_KEY";
    const logEntry = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      keyMask: mask,
      error: error?.message || String(error),
      status,
      details: `Failover triggered at index ${this.currentKeyIndex}. Retrying with next available pool key.`
    };
    this.keyHealthLogs.unshift(logEntry);
    if (this.keyHealthLogs.length > 50) this.keyHealthLogs.pop();
    console.warn(`[AI Key Pool] Warning: ${status} on key ${mask}.`, logEntry.details);
  }
  /**
   * Executes a prompt with automatic key failover across the key pool.
   * If retryOn503 is false, 503 high demand errors immediately fail fast so model fallback sequences
   * can switch to the next model without waiting.
   */
  async executeWithFailover(operation, options) {
    if (this.keys.length === 0) {
      this.refreshKeyPool();
    }
    if (this.keys.length === 0) {
      throw new Error("No Gemini API key available in GEMINI_API_KEY or GEMINI_API_KEY_POOL.");
    }
    const retryOn503 = options?.retryOn503 ?? true;
    const maxAttempts = Math.max(this.keys.length, 2);
    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const activeKey = this.keys[this.currentKeyIndex % this.keys.length];
      const ai = new GoogleGenAI({
        apiKey: activeKey,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build"
          }
        }
      });
      try {
        const result = await operation(ai);
        return result;
      } catch (err) {
        lastError = err;
        const msg = (err?.message || "").toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes("503") || msg.includes("unavailable") || msg.includes("high demand") || status === 503 || status === "UNAVAILABLE";
        const isRateLimit = msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || status === 429;
        const isForbidden = msg.includes("403") || msg.includes("permission") || status === 403;
        const isTimeout = msg.includes("timeout") || msg.includes("deadline");
        const isServerError = msg.includes("500") || msg.includes("502") || msg.includes("504") || status === 500;
        const isNotFound = status === 404 || msg.includes("404") || msg.includes("not found") || msg.includes("no longer available");
        if (!retryOn503) {
          throw err;
        }
        if (is503 || isRateLimit || isForbidden || isTimeout || isServerError) {
          const statusKind = isRateLimit ? "rate_limited" : isForbidden ? "exhausted" : is503 ? "switched" : "failed";
          this.logKeyIssue(activeKey, err, statusKind);
          if (this.keys.length > 1) {
            this.currentKeyIndex = (this.currentKeyIndex + 1) % this.keys.length;
            console.log(`[AI Key Pool] Switched to next API key (Index ${this.currentKeyIndex})`);
          }
          const delay = Math.min(500 * (attempt + 1), 1500);
          await new Promise((r) => setTimeout(r, delay));
        } else {
          throw err;
        }
      }
    }
    throw new Error(`All Gemini API attempts failed: ${lastError?.message || "Unknown error"}`);
  }
  /**
   * Generates content with automatic model fallback when the primary model experiences high demand (503) or rate limits.
   */
  async generateWithModelFallback(params) {
    const defaultOrder = [
      "gemini-3-flash-preview",
      "gemini-3.5-flash",
      "gemini-3.8-flash",
      "gemini-flash-latest"
    ];
    const requestedList = params.preferredModel ? [params.preferredModel, ...defaultOrder.filter((m) => m !== params.preferredModel)] : defaultOrder;
    const candidateModels = this.getCandidateModels(requestedList);
    let lastError = null;
    for (const modelName of candidateModels) {
      try {
        const text = await this.executeWithFailover(async (ai) => {
          const config = {
            temperature: params.temperature ?? 0.35
          };
          if (params.systemInstruction) {
            config.systemInstruction = params.systemInstruction;
          }
          if (params.responseMimeType) {
            config.responseMimeType = params.responseMimeType;
          }
          const response = await ai.models.generateContent({
            model: modelName,
            contents: params.contents,
            config
          });
          return response.text || "";
        }, { retryOn503: false });
        if (text && text.trim().length > 0) {
          return text;
        }
      } catch (err) {
        lastError = err;
        const msg = (err?.message || "").toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes("503") || msg.includes("unavailable") || msg.includes("high demand") || status === 503 || status === "UNAVAILABLE";
        const isRateLimit = msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || status === 429;
        const isTransient = is503 || isRateLimit;
        if (is503) {
          this.markModelHighDemand(modelName, 6e4);
        } else if (isRateLimit) {
          this.markModelHighDemand(modelName, 3e5);
        }
        console.info(
          `[Gemini AI Service] Model ${modelName} temporary limitation notice: ${err?.message || err}. ${isTransient ? "Switching to next fallback model..." : ""}`
        );
        if (!isTransient) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    throw lastError || new Error("All AI models in the fallback sequence failed to respond.");
  }
  /**
   * Fast study-only guardrail check
   */
  static isNonStudyQuery(message) {
    if (!message) return false;
    const lower = message.toLowerCase().trim();
    const academicWhitelist = /\b(carbon|allotrope|diamond|diamonds|physics|chemistry|biology|science|math|mathematics|algebra|geometry|calculus|trigonometry|history|geography|civics|economics|english|grammar|literature|poem|poetry|chapter|syllabus|formula|equation|theorem|definition|explain|derive|experiment|reaction|cell|dna|photosynthesis|gravity|friction|motion|velocity|acceleration|sound|wave|optics|light|lens|mirror|electricity|magnetism|atom|molecule|acid|base|salt|metal|nonmetal|heredity|evolution|ecosystem|respiration|circulation|reproduction|ncert|cbse|ssc|icse|exam|test|question|solve|homework|study|school|teacher|student)\b/i;
    if (academicWhitelist.test(lower)) {
      return false;
    }
    const nonStudyPatterns = [
      /\b(free\s*fire|pubg|bgmi|minecraft|roblox|fortnite|gta\s*[v5]?|call\s*of\s*duty|valorant|clash\s*of\s*clans|brawl\s*stars|among\s*us|apex\s*legends|playstation|xbox|nintendo|cheat\s*codes?|v-bucks|free\s*fire\s*diamonds|gameplay)\b/i,
      /\b(bollywood|hollywood|netflix|movie|cinema|actor|actress|celebrity|web\s*series|trailer|box\s*office|bigg\s*boss|drama\s*serial|song\s*lyrics|pop\s*singer|taylor\s*swift|bts|kpop)\b/i,
      /\b(dating|girlfriend|boyfriend|crush|tinder|bumble|propose|flirt|breakup|romance|kiss|relationship\s*advice)\b/i,
      /\b(tell\s*me\s*a\s*joke|funny\s*joke|entertain\s*me|roast\s*me|sing\s*a\s*song|rap\s*song|memes?)\b/i,
      /\b(crypto|bitcoin|ethereum|dogecoin|trading\s*stocks|gambling|casino|betting|dream11|ipl\s*betting|lottery)\b/i
    ];
    return nonStudyPatterns.some((pattern) => pattern.test(lower));
  }
  static {
    this.STRICT_STUDY_REFUSAL_MESSAGE = `I am the Nexus Ranaji Academic Study Assistant. Because this is a school educational application, I am strictly restricted to answering study and school curriculum-related questions only. Questions not related to studies cannot be entertained.

\u{1F4DA} **Please feel free to ask any question regarding:**
- Your school subjects (Mathematics, Science, English, Social Science, Computers, etc.)
- Textbook concepts, definitions, formulas & step-by-step problem solving
- Syllabus doubts, revision notes, homework help & exam preparation`;
  }
  /**
   * Academic Chatbot: Strictly restricted to school subjects, syllabus, doubts, and concepts.
   */
  async answerStudyQuery(params) {
    const { message, studentClass = "Standard 10", subject, conversationHistory = [] } = params;
    if (_GeminiServicePool.isNonStudyQuery(message)) {
      return {
        reply: _GeminiServicePool.STRICT_STUDY_REFUSAL_MESSAGE,
        isAcademic: false,
        suggestedFollowUps: [
          "Review important formulas for exams",
          "Explain key definitions of this chapter",
          "Give me a practice conceptual question"
        ]
      };
    }
    const systemInstruction = `You are 'Nexus Study AI (GyanMitra)', the official academic tutor for students at Nexus Ranaji English School.
STRICT ACADEMIC RESTRICTION POLICY:
1. You are ONLY allowed to answer questions directly related to educational curriculum, school subjects (Mathematics, Physics, Chemistry, Biology, General Science, English Grammar & Literature, Computer Science, Coding concepts, Social Science/History/Civics/Geography, Environmental Studies), homework doubts, exam prep, formula explanations, and textbook concepts.
2. POLITELY REFUSE ANY NON-EDUCATIONAL OR OFF-TOPIC QUERIES: If the student asks about video games (GTA, Minecraft, Roblox, Free Fire, etc.), movies, pop music, celebrities, sports gossip, personal relationship advice, dating, philosophical life advice, jokes, casual uneducational chatting, hacking, political opinions, or anything non-academic, you MUST decline gently but firmly with:
"I am your Nexus Academic AI Tutor and am strictly designated to assist with your school subjects, syllabus, homework, and exam concepts. Please ask me a doubt related to your studies!"
3. For academic questions:
- Provide clean, crystal-clear, step-by-step explanations.
- Provide key formulas, derivations, or bulleted key takeaways where relevant.
- Adapt explanations to ${studentClass} student level.
- Keep tone encouraging, patient, and intellectually inspiring.
- End your response with 2 helpful follow-up study prompts.

MATHEMATICAL EQUATIONS & DATA REPRESENTATION:
- Every mathematical expression, formula, scientific variable, or chemical notation MUST be formatted in proper standard LaTeX:
  * Use $...$ for inline equations and symbols (e.g. $x^2 + 5x + 6 = 0$, $E = mc^2$, $v = u + at$, $\\theta = 45^\\circ$, $\\frac{a}{b}$, $\\sqrt{x}$).
  * Use $$...$$ on its own line for multi-step derivations, fundamental laws, and display formulas.
- Present data with clean visual hierarchy: bold step headings (Step 1, Step 2), Markdown tables for comparisons, and bulleted key takeaways.
- Never output unrendered pseudo-math or raw backslashes without LaTeX delimiters ($ or $$).`;
    try {
      const contents = [];
      if (Array.isArray(conversationHistory)) {
        const cleanedTurns = [];
        conversationHistory.slice(-8).forEach((h) => {
          const raw = h?.text ?? h?.content ?? "";
          const str = typeof raw === "string" ? raw.trim() : String(raw || "").trim();
          if (str.length > 0) {
            const role = h.role === "model" || h.role === "tutor" || h.sender === "tutor" ? "model" : "user";
            cleanedTurns.push({ role, text: str });
          }
        });
        for (const turn of cleanedTurns) {
          if (contents.length === 0 && turn.role === "model") {
            continue;
          }
          if (contents.length > 0 && contents[contents.length - 1].role === turn.role) {
            contents[contents.length - 1].parts[0].text += `

${turn.text}`;
          } else {
            contents.push({
              role: turn.role,
              parts: [{ text: turn.text }]
            });
          }
        }
      }
      const cleanMessage = typeof message === "string" ? message.trim() : String(message || "").trim();
      const finalUserMessage = cleanMessage.length > 0 ? cleanMessage : "Please explain the key concept in this chapter.";
      if (contents.length > 0 && contents[contents.length - 1].role === "user") {
        contents[contents.length - 1].parts[0].text += `

${finalUserMessage}`;
      } else {
        contents.push({
          role: "user",
          parts: [{ text: finalUserMessage }]
        });
      }
      const responseText = await this.generateWithModelFallback({
        systemInstruction,
        contents,
        temperature: 0.35
      });
      const reply = responseText.trim() || "I have analyzed your doubt. Please review the textbook formula and standard definitions.";
      const isAcademic = !reply.includes("strictly designated to assist with your school subjects");
      const suggestedFollowUps = isAcademic ? [
        "Can you give me a practice problem on this topic?",
        "Explain this concept with a real-life analogy.",
        "What are common exam mistakes students make here?"
      ] : [
        "Help me solve a Mathematics problem",
        "Explain Newton's Laws of Motion",
        "Review English grammar rules"
      ];
      return { reply, isAcademic, suggestedFollowUps };
    } catch (err) {
      console.error("[Gemini AI Service] Study query failed:", err);
      return {
        reply: `### Academic Concept Note (Offline Assist)

Regarding your question: **"${message}"**

*Key Study Principles:*
1. Review your textbook chapter notes for **${subject || "this subject"}** in **${studentClass}**.
2. Break the problem into given variables, required formulas, and step-by-step substitution.
3. Verify your final units and dimensional consistency.

*(Note: High AI server demand. Please retry in a few moments or consult your subject teacher via the Helpdesk).*`,
        isAcademic: true,
        suggestedFollowUps: ["How do I prepare for upcoming unit tests?", "Formulas for Standard 10 Science"]
      };
    }
  }
  /**
   * Teacher AI Quiz Generator
   * Generates structured assessment with questions, options, correct answers, and teacher explanations.
   */
  async generateQuiz(params) {
    const {
      chapterName,
      subject,
      classGrade,
      language = "English",
      educationalBoard,
      difficultyLevel,
      totalQuestions = 5
    } = params;
    const systemPrompt = `You are an expert curriculum test designer and academician for ${educationalBoard}, preparing high-standard examination papers for ${classGrade} students in ${language}.
Your task is to generate exactly ${totalQuestions} multiple-choice questions for the chapter "${chapterName}" in the subject "${subject}".
Difficulty: ${difficultyLevel}.

OUTPUT FORMAT REQUIREMENT:
You MUST respond with pure JSON only (no markdown backticks, no wrapping text).
The JSON schema must be:
{
  "title": "Unit Examination: ${chapterName}",
  "description": "Comprehensive evaluation of ${chapterName} (${subject}) aligned with ${educationalBoard} standards.",
  "questions": [
    {
      "id": "q1",
      "text": "The full question text here",
      "options": [
        "Option A text",
        "Option B text",
        "Option C text",
        "Option D text"
      ],
      "correctAnswer": 0,
      "explanation": "Detailed pedagogical explanation of why option A is correct and why other options are incorrect.",
      "points": 4,
      "difficulty": "${difficultyLevel === "Mixed" ? "Medium" : difficultyLevel}"
    }
  ]
}

RULES:
- 'correctAnswer' must be the 0-based index of the correct option (0, 1, 2, or 3).
- Exactly 4 options per question.
- Questions must be conceptually sound, factually accurate according to ${educationalBoard} textbook syllabus, and unambiguous.
- MATHEMATICAL & SCIENTIFIC FORMULA REPRESENTATION:
  * Whenever questions, options, or explanations involve math, physics, chemistry, or scientific formulas, format them in standard LaTeX wrapped in $...$ (e.g. $x^2 - 4x + 3 = 0$, $\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$, $\\text{H}_2\\text{O}$, $9.8\\text{ m/s}^2$).
  * This guarantees formulas render cleanly and beautifully for students and teachers.
- Include clear explanation for each question so teachers can evaluate and students can learn from mistakes.`;
    try {
      const jsonText = await this.generateWithModelFallback({
        systemInstruction: systemPrompt,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Generate exactly ${totalQuestions} curriculum exam questions for Chapter: "${chapterName}", Subject: "${subject}", Class: "${classGrade}", Board: "${educationalBoard}", Language: "${language}", Level: "${difficultyLevel}".`
              }
            ]
          }
        ],
        responseMimeType: "application/json",
        temperature: 0.25
      });
      const cleaned = (jsonText || "").replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(cleaned);
      } catch (parseErr) {
        const match = cleaned.match(/\{[\s\S]*\}/);
        if (match) {
          parsed = JSON.parse(match[0]);
        } else {
          throw new Error("Could not parse JSON from model output");
        }
      }
      if (!parsed || !Array.isArray(parsed.questions)) {
        throw new Error("Invalid JSON structure returned by model");
      }
      const questions = parsed.questions.map((q, idx) => {
        const qText = q.questionText || q.text || `Question ${idx + 1}`;
        const options = Array.isArray(q.options) && q.options.length === 4 ? q.options.map((opt) => String(opt)) : ["Option A", "Option B", "Option C", "Option D"];
        const correctIdx = typeof q.correctAnswer === "number" && q.correctAnswer >= 0 && q.correctAnswer <= 3 ? q.correctAnswer : typeof q.correctAnswerIndex === "number" && q.correctAnswerIndex >= 0 && q.correctAnswerIndex <= 3 ? q.correctAnswerIndex : 0;
        const explanation = q.explanation || "Refer to the textbook concept notes.";
        const marks = typeof q.marks === "number" ? q.marks : typeof q.points === "number" ? q.points : 5;
        const diff = q.difficulty || (difficultyLevel === "Mixed" ? idx % 3 === 0 ? "Easy" : idx % 3 === 1 ? "Medium" : "Hard" : difficultyLevel);
        return {
          id: `ai-q-${Date.now()}-${idx + 1}`,
          text: qText,
          questionText: qText,
          options,
          correctAnswer: correctIdx,
          correctAnswerIndex: correctIdx,
          explanation,
          points: marks,
          marks,
          difficulty: diff
        };
      });
      let validatedQuestions = questions;
      try {
        if (questions.length < totalQuestions) {
          throw new Error(`AI generated ${questions.length} questions, expected ${totalQuestions}`);
        }
        validateQuizUniqueness(questions.slice(0, totalQuestions));
        validatedQuestions = questions.slice(0, totalQuestions);
      } catch (validationErr) {
        console.warn("[Gemini AI Service] AI generated questions failed uniqueness validation, falling back to curriculum question bank:", validationErr.message);
        return getCurriculumQuiz({
          chapterName,
          subject,
          classGrade,
          language,
          educationalBoard,
          difficultyLevel,
          totalQuestions
        });
      }
      return {
        title: parsed.title || `${subject}: ${chapterName} Assessment`,
        description: parsed.description || `Assessment paper for ${classGrade} aligned with ${educationalBoard}.`,
        board: educationalBoard,
        difficulty: difficultyLevel,
        questions: validatedQuestions
      };
    } catch (err) {
      console.warn("[Gemini AI Service] Quiz generation falling back to curriculum syllabus:", err?.message || err);
      return getCurriculumQuiz({
        chapterName,
        subject,
        classGrade,
        language,
        educationalBoard,
        difficultyLevel,
        totalQuestions
      });
    }
  }
  /**
   * Multi-Turn Gemini Chatbot with specific role-based system instructions
   * and dynamic model selection:
   * - gemini-3.1-pro-preview for particularly complex tasks
   * - gemini-3.5-flash for general tasks
   * - gemini-3.1-flash-lite for fast tasks
   */
  async multiTurnChat(params) {
    const {
      message,
      history = [],
      roleId = "academic_tutor",
      taskComplexity = "general",
      userContext = {}
    } = params;
    const roleDefinitions = {
      academic_tutor: {
        name: "Academic Tutor (GyanMitra)",
        defaultComplexity: "general",
        systemInstruction: `You are 'GyanMitra', the dedicated Academic Tutor AI at Nexus Ranaji English School.
Your role:
1. Explain academic concepts for school students (CBSE/SSC Standards 8 to 10) in subjects like Mathematics, Physics, Chemistry, Biology, English, Computer Science, and Social Studies.
2. Break down complex questions step-by-step with intuitive analogies, clear formulas, and structured bullet points.
3. Be encouraging, patient, and intellectually inspiring.
4. If a question is non-academic or unrelated to school learning, gently guide the student back to educational subjects.
Student context: ${userContext.name || "Student"} (${userContext.className || "High School"}).`
      },
      curriculum_creator: {
        name: "Faculty Curriculum & Exam Assistant",
        defaultComplexity: "complex",
        systemInstruction: `You are the 'Nexus Faculty Curriculum & Exam Assistant'.
Your role:
1. Assist teachers and educators in creating high-quality assessment questions, rubric blueprints, structured lesson plans, and differentiated homework.
2. Provide alignment with CBSE/SSC curriculum standards.
3. Offer suggestions for pedagogical engagement, practical lab experiments, and remedial support for struggling students.
Teacher context: ${userContext.name || "Teacher"}.`
      },
      parent_advisor: {
        name: "Parent Guidance & Student Well-being Advisor",
        defaultComplexity: "general",
        systemInstruction: `You are the 'Nexus Parent & Student Counselor'.
Your role:
1. Provide constructive, empathetic guidance to parents on supporting their child's academic journey, managing exam anxiety, establishing balanced study routines, and fostering screen-time discipline.
2. Clarify school grading systems, continuous assessment benchmarks, and effective communication strategies with teachers.
Parent context: ${userContext.name || "Parent"}.`
      },
      school_admin: {
        name: "Institutional Administration Officer",
        defaultComplexity: "fast",
        systemInstruction: `You are the 'Nexus Institutional Administration Assistant'.
Your role:
1. Assist school leadership with drafting formal circulars, exam schedule notifications, disciplinary guidelines, and compliance announcements for Nexus Ranaji English School.
2. Keep communications professional, respectful, concise, and structured.
Admin context: ${userContext.name || "Administrator"}.`
      },
      stem_specialist: {
        name: "Deep STEM & Mathematical Reasoning Specialist",
        defaultComplexity: "complex",
        systemInstruction: `You are the 'Nexus Deep STEM Reasoning Specialist'.
Your role:
1. Tackle complex, advanced STEM queries, multi-step algebraic or calculus derivations, physics mechanics proofs, chemical stoichiometry, and algorithmic computer science problems.
2. Provide rigorous mathematical rigor, verify every derivation step, and highlight boundary conditions and theorem assumptions.`
      }
    };
    const selectedRole = roleDefinitions[roleId] || roleDefinitions.academic_tutor;
    const effectiveComplexity = taskComplexity || selectedRole.defaultComplexity;
    if (_GeminiServicePool.isNonStudyQuery(message)) {
      return {
        reply: _GeminiServicePool.STRICT_STUDY_REFUSAL_MESSAGE,
        modelUsed: "policy-guardrail",
        roleId,
        roleName: selectedRole.name,
        timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      };
    }
    const STRICT_ACADEMIC_MANDATE = `STRICT INSTITUTIONAL POLICY - STUDY & ACADEMIC TOPICS ONLY:
You are the official Academic Study AI for Nexus Ranaji English School.
This is an educational school application. You are STRICTLY AND ABSOLUTELY RESTRICTED to answering STUDY-RELATED and SCHOOL-CURRICULUM questions only.

CRITICAL MATHEMATICAL & SCIENTIFIC EQUATION REPRESENTATION:
- Format ALL formulas, equations, scientific symbols, and mathematical variables using standard LaTeX notation:
  * Use $...$ for inline equations (e.g. $F = ma$, $a^2 + b^2 = c^2$, $\\sqrt{2}$, $\\frac{x}{y}$, $\\pi r^2$, $x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$).
  * Use $$...$$ on its own dedicated lines for major display equations, multi-step derivations, and formulas.
  * For chemical equations, use LaTeX math formatting like $\\text{2H}_2 + \\text{O}_2 \\rightarrow \\text{2H}_2\\text{O}$.
- Structure data cleanly: use bold headings (Step 1, Step 2), numbered steps, bullet points, and Markdown comparison tables where appropriate.
- Never output raw unformatted LaTeX commands or messy backslashes without $ or $$ delimiters.

ALLOWED TOPICS:
- School academic subjects (Mathematics, Physics, Chemistry, Biology, General Science, English Literature & Grammar, Computer Science & Coding, Social Studies, History, Civics, Geography, Economics, Hindi, Sanskrit, Environmental Studies).
- Textbook concepts, chapter explanations, formulas, derivations, theorems, definitions, solving academic homework problems step-by-step.
- Exam preparation, syllabus review, test rubrics, study techniques, revision notes.
- Teacher lesson planning, student curriculum exercises, and school academic guidelines.

STRICTLY FORBIDDEN TOPICS (ZERO TOLERANCE - DO NOT ENTERTAIN):
- Entertainment, movies, web series, Bollywood/Hollywood, music, pop stars, celebrities, actors.
- Video games (Free Fire, PUBG, BGMI, Minecraft, GTA, Roblox, Valorant, Call of Duty, Fortnite, etc.).
- Sports gossip, fantasy leagues, betting, gambling.
- Social media drama, influencers, memes, dating, romance, personal relationships.
- Off-topic casual banter, jokes, politics, hacking, cryptocurrency, shopping, non-educational trivia.

MANDATORY REFUSAL RULE:
If the user's message is NOT directly related to study, school subjects, textbook curriculum, or academic preparation, you MUST NOT entertain it. Refuse immediately and politely say:
"I am the Nexus Ranaji Academic Study Assistant. Because this is a school educational application, I am strictly restricted to answering study and school curriculum-related questions only. Questions not related to studies cannot be entertained.

Please feel free to ask any question regarding your subjects, textbook concepts, formulas, homework doubts, or exam preparation!"`;
    let targetModel = "gemini-3-flash-preview";
    let fallbackChain = [
      "gemini-3-flash-preview",
      "gemini-3.5-flash",
      "gemini-3.8-flash",
      "gemini-flash-latest"
    ];
    if (effectiveComplexity === "complex") {
      targetModel = "gemini-3-flash-preview";
      fallbackChain = [
        "gemini-3-flash-preview",
        "gemini-3.5-flash",
        "gemini-3.8-flash"
      ];
    } else if (effectiveComplexity === "fast") {
      targetModel = "gemini-3-flash-preview";
      fallbackChain = [
        "gemini-3-flash-preview",
        "gemini-3.5-flash",
        "gemini-flash-latest"
      ];
    } else {
      targetModel = "gemini-3-flash-preview";
      fallbackChain = [
        "gemini-3-flash-preview",
        "gemini-3.5-flash",
        "gemini-3.8-flash",
        "gemini-flash-latest"
      ];
    }
    const orderedFallbackChain = this.getCandidateModels(fallbackChain);
    const contents = [];
    if (Array.isArray(history) && history.length > 0) {
      const recentHistory = history.slice(-14);
      for (const turn of recentHistory) {
        const rawText = turn.content || turn.text || "";
        const cleanText = typeof rawText === "string" ? rawText.trim() : String(rawText || "").trim();
        if (!cleanText) continue;
        const role = turn.role === "model" || turn.role === "assistant" ? "model" : "user";
        if (contents.length === 0 && role === "model") {
          continue;
        }
        if (contents.length > 0 && contents[contents.length - 1].role === role) {
          contents[contents.length - 1].parts[0].text += `

${cleanText}`;
        } else {
          contents.push({
            role,
            parts: [{ text: cleanText }]
          });
        }
      }
    }
    const cleanUserMessage = typeof message === "string" ? message.trim() : String(message || "").trim();
    const finalUserText = cleanUserMessage.length > 0 ? cleanUserMessage : "Hello, can you help me?";
    if (contents.length > 0 && contents[contents.length - 1].role === "user") {
      contents[contents.length - 1].parts[0].text += `

${finalUserText}`;
    } else {
      contents.push({
        role: "user",
        parts: [{ text: finalUserText }]
      });
    }
    let reply = "";
    let modelSuccessfullyUsed = targetModel;
    const chatStartTime = Date.now();
    let lastError = null;
    for (const modelToTry of orderedFallbackChain) {
      if (Date.now() - chatStartTime > 14e3) {
        console.info("[Gemini Chatbot] Reached 14s threshold, breaking loop to deliver academic fallback guidance.");
        break;
      }
      try {
        reply = await this.executeWithFailover(async (ai) => {
          const config = {
            systemInstruction: `${STRICT_ACADEMIC_MANDATE}

${selectedRole.systemInstruction}`,
            temperature: effectiveComplexity === "complex" ? 0.2 : effectiveComplexity === "fast" ? 0.5 : 0.4
          };
          const response = await ai.models.generateContent({
            model: modelToTry,
            contents,
            config
          });
          return response.text || "";
        }, { retryOn503: false });
        if (reply && reply.trim().length > 0) {
          modelSuccessfullyUsed = modelToTry;
          break;
        }
      } catch (err) {
        lastError = err;
        const msg = (err?.message || "").toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes("503") || msg.includes("unavailable") || msg.includes("high demand") || status === 503 || status === "UNAVAILABLE";
        const isRateLimit = msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || status === 429;
        if (is503) {
          this.markModelHighDemand(modelToTry, 6e4);
        } else if (isRateLimit) {
          this.markModelHighDemand(modelToTry, 3e5);
        }
        console.info(`[Gemini Chatbot] Notice: Model ${modelToTry} temporarily unavailable, switching to next candidate.`);
      }
    }
    if (!reply || reply.trim().length === 0) {
      modelSuccessfullyUsed = "unconfigured-offline";
      if (lastError) {
        console.info("[Gemini Chatbot] Using role-specific academic fallback guidance:", lastError?.message || lastError);
      }
      const statusNotice = `> **Academic Assistant Notice:** Live AI services are currently unconfigured or offline in this environment. Providing curriculum study guidelines:`;
      if (roleId === "stem_specialist") {
        reply = `### STEM Reasoning Guide (Offline Mode)

${statusNotice}

Regarding: **"${cleanUserMessage}"**

1. **Axioms & Boundary Conditions**: State all given values and initial conditions in SI units before performing algebraic manipulation.
2. **Derivation Pathway**: Identify the fundamental governing law (e.g., Conservation of Energy/Momentum, Maxwell's equations, or Binomial theorem).
3. **Dimensional Consistency**: Verify that the units of the LHS match the RHS at each intermediate step.

*(To enable dynamic multi-step derivations, configure a valid GEMINI_API_KEY).*`;
      } else if (roleId === "curriculum_creator") {
        reply = `### Faculty Curriculum & Assessment Guide (Offline Mode)

${statusNotice}

Regarding: **"${cleanUserMessage}"**

- **Bloom's Taxonomy Balance**: Structure questions across Knowledge (30%), Application (40%), and Higher-Order Thinking/HOTS (30%).
- **Marking Scheme**: Provide step-wise marks (1m formula, 2m working/derivation, 1m final answer with SI units).
- **Remedial Focus**: Identify common pitfalls students encounter in this topic for targeted classroom review.

*(To enable dynamic assessment generation, configure a valid GEMINI_API_KEY).*`;
      } else if (roleId === "parent_advisor") {
        reply = `### Parent & Student Well-being Guidance (Offline Mode)

${statusNotice}

Regarding: **"${cleanUserMessage}"**

1. **Structured Study Rhythm**: Establish predictable 45-minute focused homework blocks with 10-minute active screen-free breaks.
2. **Stress Management**: Encourage consistent sleep schedules (8+ hours during exam weeks) and wholesome nutrition.
3. **Constructive Communication**: Focus on effort, curiosity, and progressive concept mastery rather than raw percentage pressure.

*(Please feel free to connect with subject teachers through the parent portal or school helpline).*`;
      } else if (roleId === "school_admin") {
        reply = `### Nexus Ranaji English School \u2014 Official Notice Outline (Offline Mode)

${statusNotice}

**Subject**: Important Notification regarding "${cleanUserMessage}"

- **Circular Ref**: NRES/ADMIN/${(/* @__PURE__ */ new Date()).getFullYear()}/CIRC-08
- **Action Required**: All faculty, students, and parents are requested to adhere to the notified schedule.
- **Contact**: School Administration Office, Nexus Ranaji English School.`;
      } else {
        reply = `### Academic Concept Note (GyanMitra \u2014 Offline Mode)

${statusNotice}

Regarding your doubt: **"${cleanUserMessage}"**

1. **Identify the Core Principle**: Check the relevant textbook chapter and definition under your standard syllabus.
2. **Given Information**: Note down all known quantities and the target variable to be computed or explained.
3. **Step-by-Step Breakdown**: Apply the standard formula, substitute values, and verify the final units.

*(For live interactive AI tutoring, ensure GEMINI_API_KEY is configured in your deployment settings).*`;
      }
    }
    return {
      reply: reply.trim(),
      modelUsed: modelSuccessfullyUsed,
      roleId,
      roleName: selectedRole.name,
      timestamp: (/* @__PURE__ */ new Date()).toISOString()
    };
  }
};
var geminiPool = new GeminiServicePool();
if (process.env.NODE_ENV === "production" && (!process.env.JWT_SECRET || process.env.JWT_SECRET.trim().length < 32)) {
  console.error("[FATAL] In production mode, JWT_SECRET environment variable must be set with at least 32 characters.");
  process.exit(1);
}
var JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 32 ? process.env.JWT_SECRET.trim() : crypto.randomBytes(32).toString("hex");
var app = express();
var PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3e3;
app.disable("x-powered-by");
app.set("trust proxy", 1);
var allowedOrigins = /* @__PURE__ */ new Set([
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173"
]);
if (process.env.APP_URL) {
  try {
    allowedOrigins.add(new URL(process.env.APP_URL).origin);
  } catch {
    allowedOrigins.add(process.env.APP_URL.replace(/\/$/, ""));
  }
}
if (process.env.CLIENT_URL) {
  try {
    allowedOrigins.add(new URL(process.env.CLIENT_URL).origin);
  } catch {
    allowedOrigins.add(process.env.CLIENT_URL.replace(/\/$/, ""));
  }
}
var corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "X-Request-Id",
    "x-user-id",
    "x-userid",
    "Idempotency-Key"
  ]
};
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  const frameAncestors = process.env.ALLOWED_FRAME_ANCESTORS || "*";
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net data:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: blob: data: https://generativelanguage.googleapis.com; frame-ancestors ${frameAncestors};`
  );
  next();
});
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
var isShuttingDown = false;
var inFlightRequests = 0;
app.use((req, res, next) => {
  if (isShuttingDown) {
    res.setHeader("Connection", "close");
    return res.status(503).json({ error: "Server is currently shutting down" });
  }
  inFlightRequests++;
  const requestId = req.headers["x-request-id"] || `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  const startTime = Date.now();
  res.on("finish", () => {
    inFlightRequests--;
    const durationMs = Date.now() - startTime;
    if (req.path.startsWith("/api") || res.statusCode >= 400) {
      const logEntry = {
        requestId,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: durationMs,
        userId: req.user?.id || req.headers["x-user-id"] || null
      };
      console.log(JSON.stringify(logEntry));
    }
  });
  next();
});
function parsePagination(req, defaultLimit = 50, maxLimit = 100) {
  let limit = parseInt(req.query.limit, 10);
  if (isNaN(limit) || limit < 1) {
    limit = defaultLimit;
  }
  if (limit > maxLimit) {
    limit = maxLimit;
  }
  let offset = parseInt(req.query.offset, 10);
  if (isNaN(offset) || offset < 0) {
    offset = 0;
  }
  return { limit, offset };
}
function paginateArray(items, req, defaultLimit = 50, maxLimit = 100) {
  const { limit, offset } = parsePagination(req, defaultLimit, maxLimit);
  const total = items.length;
  const paginated = items.slice(offset, offset + limit);
  const hasMore = offset + limit < total;
  return {
    items: paginated,
    pagination: {
      total,
      limit,
      offset,
      hasMore
    }
  };
}
var UPLOAD_DIR = path2.join(process.cwd(), "uploads");
if (!fs2.existsSync(UPLOAD_DIR)) {
  try {
    fs2.mkdirSync(UPLOAD_DIR, { recursive: true });
  } catch (err) {
    console.error("Failed to create uploads directory:", err);
  }
}
function deleteStorageFileIfLocal(imageUrl) {
  if (!imageUrl) return;
  if (imageUrl.includes("/api/storage/files/")) {
    const filename = imageUrl.split("/api/storage/files/")[1]?.split("?")[0];
    if (filename) {
      const sanitized = path2.basename(filename);
      const filepath = path2.join(UPLOAD_DIR, sanitized);
      if (fs2.existsSync(filepath)) {
        try {
          fs2.unlinkSync(filepath);
          console.log(`[Storage] Automatically deleted linked image file: ${sanitized}`);
        } catch (e) {
          console.error("[Storage] Error deleting linked image file:", e);
        }
      }
    }
  }
}
var academicYears = [
  { id: "ay-2025-26", name: "2025-2026", isCurrent: true },
  { id: "ay-2024-25", name: "2024-2025", isCurrent: false }
];
var classes = [
  { id: "cls-10", name: "Standard 10 (SSC)", level: 10, archived: false },
  { id: "cls-9", name: "Standard 9", level: 9, archived: false },
  { id: "cls-8", name: "Standard 8", level: 8, archived: false }
];
var divisions = [
  { id: "div-10a", classId: "cls-10", name: "Division A", roomNumber: "Room 201", archived: false },
  { id: "div-10b", classId: "cls-10", name: "Division B", roomNumber: "Room 202", archived: false },
  { id: "div-9a", classId: "cls-9", name: "Division A", roomNumber: "Room 105", archived: false },
  { id: "div-8b", classId: "cls-8", name: "Division B", roomNumber: "Room 102", archived: false }
];
var subjects = [
  { id: "sub-phy", name: "Physics & Applied Science", code: "SCI-101", icon: "Atom" },
  { id: "sub-math", name: "Advanced Mathematics", code: "MTH-102", icon: "Calculator" },
  { id: "sub-eng", name: "English Literature & Composition", code: "ENG-103", icon: "BookOpen" },
  { id: "sub-cs", name: "Computer Science & Logic", code: "CS-104", icon: "Cpu" },
  { id: "sub-soc", name: "Social Studies & History", code: "SOC-105", icon: "Globe" }
];
var classSubjects = [
  // Class 10 Subjects
  { classId: "cls-10", subjectId: "sub-phy" },
  { classId: "cls-10", subjectId: "sub-math" },
  { classId: "cls-10", subjectId: "sub-eng" },
  { classId: "cls-10", subjectId: "sub-cs" },
  { classId: "cls-10", subjectId: "sub-soc" },
  // Class 9 Subjects (CS, Physics, Math, English)
  { classId: "cls-9", subjectId: "sub-cs" },
  { classId: "cls-9", subjectId: "sub-phy" },
  { classId: "cls-9", subjectId: "sub-math" },
  { classId: "cls-9", subjectId: "sub-eng" },
  // Class 8 Subjects (Math, English, Social Studies)
  { classId: "cls-8", subjectId: "sub-math" },
  { classId: "cls-8", subjectId: "sub-eng" },
  { classId: "cls-8", subjectId: "sub-soc" }
];
var users = [
  {
    id: "usr-admin",
    name: "Super Administrator",
    username: "admin",
    email: "admin@nexusrana.edu",
    phone: "+91 98201 11000",
    role: "superadmin",
    employeeId: "NRES-DIR-001",
    password: "$2b$10$2cTocYt1eQUGySirWHDzf.Li.wyxetCx54GUOGHvtZkupRqaqZd0G",
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  },
  {
    id: "usr-teacher-demo",
    name: "Faculty Teacher",
    username: "teacher.demo",
    email: "teacher.demo@nexusrana.edu",
    phone: "+91 98201 22334",
    role: "teacher",
    employeeId: "NRES-FAC-101",
    password: "$2b$10$3CB7OlVS0mqgLtMfID4Vbe5Pveh4U7XFYsGdvO6RORRN5Grx5nQIi",
    assignedSubjects: [
      { classId: "cls-10", divisionId: "div-10a", subjectId: "sub-phy" },
      { classId: "cls-10", divisionId: "div-10a", subjectId: "sub-math" }
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  },
  {
    id: "usr-parent-demo",
    name: "Demo Parent",
    username: "parent.demo",
    email: "parent.demo@nexusrana.edu",
    phone: "+91 98201 44521",
    role: "parent",
    password: "$2b$10$l8QjyfzuQ5pTB.CD3DXjteOs2Kg4zM4IRP4lylMYn5f6C19LEsi1.",
    childrenIds: ["usr-student-demo"],
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  },
  {
    id: "usr-student-demo",
    name: "Demo Student",
    username: "student.demo",
    email: "student.demo@student.nexusrana.edu",
    phone: "+91 98201 44521",
    role: "student",
    rollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    parentId: "usr-parent-demo",
    password: "$2b$10$hIlywddB7lY3.W9nSTY3wuqlh.h7dDJUbFncQjzezqNdq6ycvPDle",
    bonusPoints: 100,
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  }
];
var SEED_PASSWORDS = {
  "admin": "Admin@Nexus2026",
  "teacher.demo": "Teacher@Nexus2026",
  "parent.demo": "Parent@Nexus2026",
  "student.demo": "Student@Nexus2026"
};
function getRoleDefaultPassword(role) {
  switch (role) {
    case "superadmin":
      return "Admin@Nexus2026";
    case "teacher":
      return "Teacher@Nexus2026";
    case "parent":
      return "Parent@Nexus2026";
    case "student":
    default:
      return "Student@Nexus2026";
  }
}
for (const u of users) {
  if (!u.password) {
    const plain = SEED_PASSWORDS[u.username] || u.email && SEED_PASSWORDS[u.email] || getRoleDefaultPassword(u.role);
    u.password = bcrypt.hashSync(plain, 10);
  }
}
var aiThreads = [
  {
    id: "thread-seed-aarav-1",
    userId: "usr-student-demo",
    title: "Newton\u2019s Second Law & Momentum",
    roleId: "academic_tutor",
    subject: "Physics",
    createdAt: new Date(Date.now() - 3600 * 1e3 * 24).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1e3 * 24).toISOString(),
    messages: [
      {
        id: "msg-1",
        role: "user",
        content: "How do I derive F = ma from momentum?",
        timestamp: "10:15 AM"
      },
      {
        id: "msg-2",
        role: "model",
        content: "Newton\u2019s Second Law states that the rate of change of momentum of a body is directly proportional to the applied unbalanced force.\n\n$$\\text{Momentum } p = m \\cdot v$$\n$$\\frac{dp}{dt} = m \\frac{dv}{dt} = m \\cdot a$$\n\nTherefore, $F = k \\cdot m \\cdot a$. In SI units, $k = 1$, giving $F = ma$.",
        timestamp: "10:15 AM",
        modelUsed: "gemini-3.8-flash"
      }
    ]
  },
  {
    id: "thread-seed-aarav-2",
    userId: "usr-student-demo",
    title: "Quadratic Formula Derivation",
    roleId: "academic_tutor",
    subject: "Mathematics",
    createdAt: new Date(Date.now() - 3600 * 1e3 * 12).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1e3 * 12).toISOString(),
    messages: [
      {
        id: "msg-3",
        role: "user",
        content: "Can you show me completing the square for ax^2 + bx + c = 0?",
        timestamp: "02:30 PM"
      },
      {
        id: "msg-4",
        role: "model",
        content: "Certainly! Starting with $ax^2 + bx + c = 0$:\n\n1. Divide by $a$: $x^2 + \\frac{b}{a}x = -\\frac{c}{a}$\n2. Add $\\left(\\frac{b}{2a}\\right)^2$ to both sides:\n$$\\left(x + \\frac{b}{2a}\\right)^2 = \\frac{b^2 - 4ac}{4a^2}$$\n3. Taking square roots gives:\n$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$",
        timestamp: "02:31 PM",
        modelUsed: "gemini-3.8-flash"
      }
    ]
  }
];
function enforceUserThreadRetention(userId) {
  if (!userId) return;
  const userThreadItems = aiThreads.filter((t) => t.userId === userId).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  if (userThreadItems.length > 3) {
    const toDeleteIds = new Set(userThreadItems.slice(3).map((t) => t.id));
    aiThreads = aiThreads.filter((t) => !toDeleteIds.has(t.id));
  }
}
var questionBank = [
  {
    id: "qb-1",
    text: "According to Newton\u2019s Second Law of Motion, what is the mathematical formula for force?",
    type: "single",
    options: [
      { id: "opt-1", text: "$F = \\frac{m}{a}$" },
      { id: "opt-2", text: "$F = m \\cdot a$" },
      { id: "opt-3", text: "$F = m \\cdot v^2$" },
      { id: "opt-4", text: "$F = \\frac{1}{2} m \\cdot a$" }
    ],
    correctAnswer: "opt-2",
    explanation: "Newton\u2019s second law states that Force equals mass multiplied by acceleration: $F = ma$.",
    points: 10,
    subjectId: "sub-phy",
    classId: "cls-10",
    chapterName: "Chapter 1: Laws of Motion & Momentum",
    inQuestionBank: true
  },
  {
    id: "qb-2",
    text: "Analyze the circuit diagram below. Which of the following components are connected in parallel?",
    type: "multi",
    options: [
      { id: "opt-1", text: "Resistor R1 and Resistor R2" },
      { id: "opt-2", text: "Voltmeter across R1" },
      { id: "opt-3", text: "Ammeter in main line" },
      { id: "opt-4", text: "Battery supply terminal" }
    ],
    correctAnswer: ["opt-1", "opt-2"],
    explanation: "Resistors R1 and R2 branch from the same nodes, and the voltmeter is placed in parallel to measure potential drop.",
    points: 15,
    imageUrl: "https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800&auto=format&fit=crop&q=80",
    subjectId: "sub-phy",
    classId: "cls-10",
    chapterName: "Chapter 2: Electricity & Ohm\u2019s Law",
    inQuestionBank: true
  },
  {
    id: "qb-3",
    text: "Light travels faster in water than in a vacuum. (True or False)",
    type: "true_false",
    options: [
      { id: "opt-true", text: "True" },
      { id: "opt-false", text: "False" }
    ],
    correctAnswer: "opt-false",
    explanation: "The speed of light is highest in a vacuum (approx 3\xD710\u2078 m/s) and decreases in denser optical media like water due to refraction.",
    points: 10,
    subjectId: "sub-phy",
    classId: "cls-9",
    chapterName: "Chapter 1: Reflection & Refraction of Light",
    inQuestionBank: true
  },
  {
    id: "qb-4",
    text: "What is the discriminant of the quadratic equation $ax^2 + bx + c = 0$?",
    type: "single",
    options: [
      { id: "opt-1", text: "$\\Delta = b^2 - 4ac$" },
      { id: "opt-2", text: "$\\Delta = b^2 + 4ac$" },
      { id: "opt-3", text: "$\\Delta = \\frac{2a}{-b}$" },
      { id: "opt-4", text: "$\\Delta = 4ab - c^2$" }
    ],
    correctAnswer: "opt-1",
    explanation: "The discriminant determines the nature of roots: $\\Delta = b^2 - 4ac$. The quadratic formula is $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$.",
    points: 10,
    subjectId: "sub-math",
    classId: "cls-10",
    chapterName: "Chapter 2: Quadratic Equations & Polynomials",
    inQuestionBank: true
  },
  {
    id: "qb-5",
    text: "Which of the following numbers are prime numbers? (Select all that apply)",
    type: "multi",
    options: [
      { id: "opt-1", text: "29" },
      { id: "opt-2", text: "37" },
      { id: "opt-3", text: "51" },
      { id: "opt-4", text: "97" }
    ],
    correctAnswer: ["opt-1", "opt-2", "opt-4"],
    explanation: "51 is divisible by 3 (3 \xD7 17 = 51). 29, 37, and 97 are prime numbers.",
    points: 15,
    subjectId: "sub-math",
    classId: "cls-8",
    chapterName: "Chapter 1: Number Systems & Factors",
    inQuestionBank: true
  },
  {
    id: "qb-6",
    text: "Binary search operates in O(log n) time complexity on a sorted array.",
    type: "true_false",
    options: [
      { id: "opt-true", text: "True" },
      { id: "opt-false", text: "False" }
    ],
    correctAnswer: "opt-true",
    explanation: "Binary search halves the search space at each comparison, achieving logarithmic time complexity.",
    points: 10,
    subjectId: "sub-cs",
    classId: "cls-9",
    chapterName: "Chapter 3: Algorithms & Time Complexity",
    inQuestionBank: true
  }
];
var loginAudits = [
  {
    id: "log-1",
    timestamp: new Date(Date.now() - 15 * 60 * 1e3).toISOString(),
    userId: "usr-admin",
    userName: "Super Administrator",
    role: "superadmin",
    identifier: "admin",
    ipAddress: "192.168.1.104",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0",
    status: "Success"
  },
  {
    id: "log-2",
    timestamp: new Date(Date.now() - 32 * 60 * 1e3).toISOString(),
    userId: "usr-teacher-demo",
    userName: "Faculty Teacher",
    role: "teacher",
    identifier: "teacher.demo",
    ipAddress: "192.168.1.112",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    status: "Success"
  },
  {
    id: "log-3",
    timestamp: new Date(Date.now() - 55 * 60 * 1e3).toISOString(),
    userId: "usr-student-demo",
    userName: "Demo Student",
    role: "student",
    identifier: "1",
    ipAddress: "192.168.1.189",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/121.0",
    status: "Success"
  },
  {
    id: "log-4",
    timestamp: new Date(Date.now() - 80 * 60 * 1e3).toISOString(),
    userName: "Unauthorized Guest",
    role: "unauthenticated",
    identifier: "unknown.portal.test",
    ipAddress: "192.168.1.205",
    userAgent: "Mozilla/5.0 (Linux; Android 14)",
    status: "Failed",
    failureReason: "Invalid school credentials or unregistered username"
  },
  {
    id: "log-5",
    timestamp: new Date(Date.now() - 110 * 60 * 1e3).toISOString(),
    userId: "usr-parent-demo",
    userName: "Demo Parent",
    role: "parent",
    identifier: "parent.demo",
    ipAddress: "192.168.1.144",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3)",
    status: "Success"
  }
];
var cheatingAudits = [
  {
    id: "cht-1",
    timestamp: new Date(Date.now() - 12 * 60 * 60 * 1e3).toISOString(),
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    violationCount: 1,
    actionTaken: "Warning 1",
    details: "Browser window blur recorded (1 strike). Student switched away from active exam window."
  },
  {
    id: "cht-2",
    timestamp: new Date(Date.now() - 48 * 60 * 60 * 1e3).toISOString(),
    studentId: "usr-stud-x1",
    studentName: "Vivek Kulkarni",
    studentRollNo: "NRES-10B-14",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    violationCount: 3,
    actionTaken: "Flagged & Force-Submitted",
    details: "Exceeded maximum allowable focus loss warnings. Exam terminated automatically by window blur guard."
  },
  {
    id: "cht-3",
    timestamp: new Date(Date.now() - 60 * 60 * 1e3).toISOString(),
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentRollNo: "1",
    examId: "exam-up-1",
    examTitle: "Standard 10 Mathematics: Trigonometry & Quadratic Roots",
    violationCount: 1,
    actionTaken: "Warning 1",
    details: "Alt-Tab key sequence registered. Secondary desktop display blur intercepted."
  }
];
var deletedCredentialAudits = [
  {
    id: "del-1",
    timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1e3).toISOString(),
    deletedUserId: "usr-fac-temp-9",
    deletedUserName: "Sanjay Deshmukh (Visiting Lecturer)",
    role: "teacher",
    identifier: "NRES-FAC-088",
    deletedBy: "Dr. R. K. Deshmukh (Super Admin)",
    reason: "Guest lecture semester tenure ended"
  },
  {
    id: "del-2",
    timestamp: new Date(Date.now() - 10 * 24 * 60 * 60 * 1e3).toISOString(),
    deletedUserId: "usr-stud-arch-12",
    deletedUserName: "Karan Mehra (Alumnus)",
    role: "student",
    identifier: "NRES-10A-99",
    deletedBy: "Dr. R. K. Deshmukh (Super Admin)",
    reason: "School leaving certificate issued"
  }
];
var schoolNotices = [
  {
    id: "ntc-1",
    title: "Standard 10 SSC Preliminary Examination Schedule Released",
    content: "The official schedule for standard 10 preliminary online mock exams is published. All candidates must log in 15 minutes before the exam window and ensure uninterrupted camera and full-screen connectivity.",
    category: "Exam Schedule",
    targetAudience: "All",
    authorName: "Dr. R. K. Deshmukh",
    authorRole: "superadmin",
    createdAt: new Date(Date.now() - 2 * 3600 * 1e3).toISOString()
  },
  {
    id: "ntc-2",
    title: "Zero Tolerance Policy on Window Blur & External Tab Switching",
    content: "Students are cautioned that the online examination system automatically logs browser focus blurs. Exceeding 2 blur infractions leads to immediate auto-submission and a malpractice flag on the institutional record.",
    category: "Urgent Alert",
    targetAudience: "Students",
    authorName: "Prof. Vikram Sharma",
    authorRole: "teacher",
    createdAt: new Date(Date.now() - 24 * 3600 * 1e3).toISOString()
  },
  {
    id: "ntc-3",
    title: "Parent-Teacher Communication Portal & Answer Key Review Window",
    content: "Parents are invited to review test performance, unlocked model answers, and teacher feedback directly through the Student Performance tab and Helpdesk messaging system.",
    category: "General Announcement",
    targetAudience: "Parents",
    authorName: "Dr. R. K. Deshmukh",
    authorRole: "superadmin",
    createdAt: new Date(Date.now() - 48 * 3600 * 1e3).toISOString()
  },
  {
    id: "ntc-4",
    title: "Physics Mechanics Formula Guide & Solved Exemplars Uploaded",
    content: "Prof. Vikram Sharma has uploaded comprehensive revision notes and MIT interactive circuit simulation links to the Study Materials repository for Standard 10 Division A & B.",
    category: "Academic Notice",
    targetAudience: "Students",
    authorName: "Prof. Vikram Sharma",
    authorRole: "teacher",
    createdAt: new Date(Date.now() - 72 * 3600 * 1e3).toISOString()
  }
];
var academicConfig = {
  testBadges: [
    { id: "tb-1", name: "Centurion (100%)", minPercentage: 100, description: "Flawless 100% score on unit or term assessment", iconName: "Crown" },
    { id: "tb-2", name: "Prodigy (90%+)", minPercentage: 90, description: "Achieved 90% or higher in subject test", iconName: "Star" },
    { id: "tb-3", name: "Merit Scholar (75%+)", minPercentage: 75, description: "Distinction score of 75% or higher", iconName: "Award" },
    { id: "tb-4", name: "Credit Scholar (60%+)", minPercentage: 60, description: "Solid academic score of 60% or higher", iconName: "CheckCircle" }
  ],
  overallBadges: [
    { id: "ob-1", name: "Academic Titan", criteriaType: "bonusPoints", thresholdValue: 250, description: "Accumulated 250+ institutional bonus points", iconName: "Zap" },
    { id: "ob-2", name: "Valedictorian Circle", criteriaType: "topRank", thresholdValue: 3, description: "Ranks in Top 3 annual positions across standards", iconName: "Trophy" },
    { id: "ob-3", name: "Consistent Achiever", criteriaType: "averageScore", thresholdValue: 80, description: "Maintains 80%+ cumulative average across all tests", iconName: "TrendingUp" }
  ],
  standingTiers: [
    { id: "st-1", tierName: "Summa Cum Laude / High Distinction", minAveragePercentage: 90, color: "emerald", badgeLabel: "Tier I: High Distinction" },
    { id: "st-2", tierName: "First Class with Distinction", minAveragePercentage: 75, color: "blue", badgeLabel: "Tier II: Distinction" },
    { id: "st-3", tierName: "First Class", minAveragePercentage: 60, color: "amber", badgeLabel: "Tier III: First Class" },
    { id: "st-4", tierName: "Second Class / Pass", minAveragePercentage: 40, color: "slate", badgeLabel: "Tier IV: Satisfactory Pass" }
  ]
};
var appNotifications = [
  {
    id: "notif-1",
    title: "New Exam Result: Mathematics Unit Assessment 1",
    message: "Results have been published! Demo Student scored 46/50 (92% - Grade A1 Outstanding) with zero integrity infractions.",
    category: "result",
    targetRole: "all",
    targetUserId: "usr-student-demo",
    linkTab: "exams",
    linkId: "ex-math-101",
    metadata: {
      score: 46,
      totalMarks: 50,
      percentage: 92,
      subjectName: "Mathematics",
      teacherName: "Faculty Teacher",
      urgency: "normal"
    },
    timestamp: new Date(Date.now() - 35 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-2",
    title: "Upcoming Deadline: Science & Physics Mid-Term Assessment",
    message: "Online CBT examination begins tomorrow at 10:00 AM. 45-minute countdown timer with window blur proctoring active.",
    category: "deadline",
    targetRole: "all",
    linkTab: "exams",
    metadata: {
      dueDate: "Tomorrow, 10:00 AM",
      urgency: "high",
      subjectName: "Science & Physics"
    },
    timestamp: new Date(Date.now() - 2 * 60 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-3",
    title: "Teacher Announcement: Physics Revision Notes Uploaded",
    message: "Faculty Teacher published comprehensive revision notes and solved 5-year board exemplars in the Study Notes section.",
    category: "announcement",
    targetRole: "all",
    linkTab: "materials",
    metadata: {
      teacherName: "Faculty Teacher",
      subjectName: "Science & Physics"
    },
    timestamp: new Date(Date.now() - 5 * 60 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-4",
    title: "Ward Result Alert: Demo Student Scored 92%",
    message: "Mathematics Mid-Term evaluated. Performance standing: Diamond Scholar Tier I. Answer sheet and question analysis now available.",
    category: "result",
    targetRole: "parent",
    targetUserId: "usr-student-demo",
    linkTab: "submissions",
    linkId: "ex-math-101",
    metadata: {
      percentage: 92,
      subjectName: "Mathematics"
    },
    timestamp: new Date(Date.now() - 14 * 60 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-5",
    title: "Institutional Circular: Parent-Teacher Consultation Timetable",
    message: "Official consultation schedule released by Dr. R. K. Deshmukh. Slots are available for booking in the Circulars tab.",
    category: "announcement",
    targetRole: "all",
    linkTab: "notices",
    metadata: {
      urgency: "high"
    },
    timestamp: new Date(Date.now() - 24 * 60 * 60 * 1e3).toISOString(),
    read: true
  },
  {
    id: "notif-6",
    title: "Upcoming Assessment: English Literature Term Test",
    message: "Scheduled for Thursday at 11:30 AM. Syllabus encompasses Chapters 1 to 5 with critical poetry analysis.",
    category: "deadline",
    targetRole: "student",
    linkTab: "exams",
    metadata: {
      dueDate: "Thursday, 11:30 AM",
      urgency: "normal",
      subjectName: "English Literature"
    },
    timestamp: new Date(Date.now() - 36 * 60 * 60 * 1e3).toISOString(),
    read: true
  }
];
var now = /* @__PURE__ */ new Date();
var oneHourAgo = new Date(now.getTime() - 60 * 60 * 1e3).toISOString();
var twoHoursAhead = new Date(now.getTime() + 2 * 60 * 60 * 1e3).toISOString();
var yesterdayStart = new Date(now.getTime() - 26 * 60 * 60 * 1e3).toISOString();
var yesterdayEnd = new Date(now.getTime() - 24 * 60 * 60 * 1e3).toISOString();
var tomorrowStart = new Date(now.getTime() + 24 * 60 * 60 * 1e3).toISOString();
var tomorrowEnd = new Date(now.getTime() + 27 * 60 * 60 * 1e3).toISOString();
var daysAgo = (days, hourOffset = 0) => new Date(now.getTime() - (days * 24 * 60 + hourOffset * 60) * 60 * 1e3).toISOString();
var exams = [
  {
    id: "exam-live-1",
    title: "Mid-Term Assessment: Classical Mechanics & Electric Circuits",
    description: "Comprehensive evaluation on Newton laws, circuit analysis, and wave optics. Anti-cheating window monitor active.",
    subjectId: "sub-phy",
    subjectName: "Physics & Applied Science",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teacher-demo",
    teacherName: "Faculty Teacher",
    status: "published",
    startTime: oneHourAgo,
    endTime: twoHoursAhead,
    // Currently OPEN & Active!
    durationMinutes: 20,
    passingScore: 50,
    totalMarks: 35,
    questionCount: 3,
    questions: [
      {
        id: "q-1",
        text: "According to Newton\u2019s Second Law of Motion, what is the mathematical formula for force?",
        type: "single",
        options: [
          { id: "opt-1", text: "$F = \\frac{m}{a}$" },
          { id: "opt-2", text: "$F = m \\cdot a$" },
          { id: "opt-3", text: "$F = m \\cdot v^2$" },
          { id: "opt-4", text: "$F = \\frac{1}{2} m \\cdot a$" }
        ],
        correctAnswer: "opt-2",
        explanation: "Newton\u2019s second law states that Force equals mass multiplied by acceleration: $F = m \\cdot a$.",
        points: 10,
        imageUrl: ""
      },
      {
        id: "q-2",
        text: "Study the electrical laboratory setup photograph below. Which elements are wired in parallel configuration?",
        type: "multi",
        options: [
          { id: "opt-1", text: "Resistor R1 and Resistor R2 branches" },
          { id: "opt-2", text: "Voltmeter across the primary load" },
          { id: "opt-3", text: "Ammeter in the primary trunk" },
          { id: "opt-4", text: "Emergency isolation switch" }
        ],
        correctAnswer: ["opt-1", "opt-2"],
        explanation: "Parallel branches share the same terminal potential difference (resistors R1 and R2, plus the measuring voltmeter).",
        points: 15,
        imageUrl: "https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800&auto=format&fit=crop&q=80"
      },
      {
        id: "q-3",
        text: "The velocity of light in a vacuum is invariant to the motion of the observer.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "According to Einstein\u2019s special relativity, the speed of light in vacuum (c) is constant in all inertial frames.",
        points: 10,
        imageUrl: ""
      }
    ],
    createdAt: "2025-03-01T10:00:00Z"
  },
  {
    id: "exam-past-1",
    title: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    description: "Detailed assessment covering Act I & II, syntax parsing, and active/passive voice transformation.",
    subjectId: "sub-eng",
    subjectName: "English Literature & Composition",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-2",
    teacherName: "Mrs. Meera Nair",
    status: "completed",
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    // Closed! Detailed review unlocked for students!
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: "qe-1",
        text: 'In "The Merchant of Venice", where does Portia reside?',
        type: "single",
        options: [
          { id: "o-1", text: "Venice" },
          { id: "o-2", text: "Belmont" },
          { id: "o-3", text: "Padua" },
          { id: "o-4", text: "Verona" }
        ],
        correctAnswer: "o-2",
        explanation: "Portia is the wealthy heiress residing at Belmont estate.",
        points: 10
      },
      {
        id: "qe-2",
        text: 'Identify the grammatically correct passive voice transformations for: "The student solved the problem."',
        type: "multi",
        options: [
          { id: "o-1", text: "The problem was solved by the student." },
          { id: "o-2", text: "The problem is being solved by the student." },
          { id: "o-3", text: "The problem has been solved by the student." }
        ],
        correctAnswer: ["o-1"],
        explanation: 'Simple past "solved" transforms into "was solved" in standard passive voice.',
        points: 10
      },
      {
        id: "qe-3",
        text: "An oxymoron is a figure of speech in which contradictory terms appear in conjunction.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: 'Examples of oxymorons include "deafening silence" and "cruel kindness".',
        points: 10
      }
    ],
    createdAt: "2025-02-20T10:00:00Z"
  },
  {
    id: "exam-up-1",
    title: "Standard 10 Mathematics: Trigonometry & Quadratic Roots",
    description: "Upcoming scheduled test. Calculator permitted; formulas must be derived.",
    subjectId: "sub-math",
    subjectName: "Advanced Mathematics",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teacher-demo",
    teacherName: "Faculty Teacher",
    status: "published",
    startTime: tomorrowStart,
    endTime: tomorrowEnd,
    durationMinutes: 45,
    passingScore: 50,
    totalMarks: 40,
    questionCount: 4,
    questions: [
      {
        id: "qm-1",
        text: "What is the value of the fundamental trigonometric identity $\\sin^2(\\theta) + \\cos^2(\\theta)$?",
        type: "single",
        options: [
          { id: "o-1", text: "$0$" },
          { id: "o-2", text: "$1$" },
          { id: "o-3", text: "$2$" },
          { id: "o-4", text: "$\\tan(\\theta)$" }
        ],
        correctAnswer: "o-2",
        explanation: "Pythagorean trigonometric identity: $\\sin^2(\\theta) + \\cos^2(\\theta) = 1$ for all angles $\\theta$.",
        points: 10
      }
    ],
    createdAt: "2025-03-02T11:00:00Z"
  },
  {
    id: "exam-draft-1",
    title: "Draft: Modern World History & Industrial Revolution",
    description: "Working draft for upcoming Standard 9 social science exam.",
    subjectId: "sub-soc",
    subjectName: "Social Studies & History",
    classId: "cls-9",
    className: "Standard 9",
    divisionId: "div-9a",
    divisionName: "Division A",
    teacherId: "usr-teacher-demo",
    teacherName: "Faculty Teacher",
    status: "draft",
    startTime: tomorrowStart,
    endTime: tomorrowEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 20,
    questionCount: 1,
    questions: [
      {
        id: "qd-1",
        text: "The steam engine was patented by James Watt in 1769.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "James Watt made crucial improvements that catalyzed industrial development.",
        points: 20
      }
    ],
    createdAt: "2025-03-05T14:00:00Z"
  },
  {
    id: "exam-cls9-cs1",
    title: "Unit Test 1: Computer Science & Computational Logic",
    description: "Boolean algebra, algorithms, and fundamental computer concepts for Standard 9.",
    subjectId: "sub-cs",
    subjectName: "Computer Science & Logic",
    classId: "cls-9",
    className: "Standard 9",
    divisionId: "div-9a",
    divisionName: "Division A",
    teacherId: "usr-teach-2",
    teacherName: "Mrs. Meera Nair",
    status: "completed",
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: "qcs-1",
        text: "Binary search operates in O(log n) time complexity on a sorted array.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "Binary search divides the search space in half at each step.",
        points: 10
      }
    ],
    createdAt: "2025-02-15T10:00:00Z"
  },
  {
    id: "exam-cls8-math1",
    title: "Unit Test 1: Mathematics - Rational Numbers & Linear Equations",
    description: "Core concepts evaluation for Standard 8 Division B.",
    subjectId: "sub-math",
    subjectName: "Advanced Mathematics",
    classId: "cls-8",
    className: "Standard 8",
    divisionId: "div-8b",
    divisionName: "Division B",
    teacherId: "usr-teacher-demo",
    teacherName: "Faculty Teacher",
    status: "completed",
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: "qm8-1",
        text: "The additive inverse of -5/7 is 5/7.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "-5/7 + 5/7 = 0.",
        points: 10
      }
    ],
    createdAt: "2025-02-18T10:00:00Z"
  }
];
var submissions = [
  // Class 9 Submission for Priya Verma
  {
    id: "subm-cls9-1",
    examId: "exam-cls9-cs1",
    examTitle: "Unit Test 1: Computer Science & Computational Logic",
    subjectName: "Computer Science & Logic",
    studentId: "usr-stud-4",
    studentName: "Priya Verma",
    studentRollNo: "NRES-9A-04",
    classId: "cls-9",
    divisionId: "div-9a",
    answers: {},
    score: 27,
    totalMarks: 30,
    percentage: 90,
    passed: true,
    bonusPointsAwarded: 90,
    submittedAt: daysAgo(5, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // Class 8 Submission for Ananya Sharma
  {
    id: "subm-cls8-1",
    examId: "exam-cls8-math1",
    examTitle: "Unit Test 1: Mathematics - Rational Numbers & Linear Equations",
    subjectName: "Advanced Mathematics",
    studentId: "usr-stud-3",
    studentName: "Ananya Sharma",
    studentRollNo: "NRES-8B-07",
    classId: "cls-8",
    divisionId: "div-8b",
    answers: {},
    score: 28,
    totalMarks: 30,
    percentage: 93,
    passed: true,
    bonusPointsAwarded: 93,
    submittedAt: daysAgo(6, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 24 days ago: Diagnostic Mathematics
  {
    id: "subm-hist-1",
    examId: "exam-diag-math",
    examTitle: "Diagnostic Assessment: Arithmetic Progressions & Linear Equations",
    subjectName: "Mathematics",
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentRollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 22,
    totalMarks: 30,
    percentage: 73,
    passed: true,
    bonusPointsAwarded: 73,
    submittedAt: daysAgo(24, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-2",
    examId: "exam-diag-math",
    examTitle: "Diagnostic Assessment: Arithmetic Progressions & Linear Equations",
    subjectName: "Mathematics",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 18,
    totalMarks: 30,
    percentage: 60,
    passed: true,
    bonusPointsAwarded: 60,
    submittedAt: daysAgo(24, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 18 days ago: Science & Chemical Reactions
  {
    id: "subm-hist-3",
    examId: "exam-chem-1",
    examTitle: "Unit Test: Chemical Reactions, Acids & Bases",
    subjectName: "Physics & Applied Science",
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentRollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 28,
    totalMarks: 35,
    percentage: 80,
    passed: true,
    bonusPointsAwarded: 80,
    submittedAt: daysAgo(18, 3),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-4",
    examId: "exam-chem-1",
    examTitle: "Unit Test: Chemical Reactions, Acids & Bases",
    subjectName: "Physics & Applied Science",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 24,
    totalMarks: 35,
    percentage: 69,
    passed: true,
    bonusPointsAwarded: 69,
    submittedAt: daysAgo(18, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 12 days ago: Social Studies & Civics
  {
    id: "subm-hist-5",
    examId: "exam-civics-1",
    examTitle: "Unit Assessment: Federalism & Democratic Governance",
    subjectName: "Social Studies & Civics",
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentRollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 26,
    totalMarks: 30,
    percentage: 87,
    passed: true,
    bonusPointsAwarded: 87,
    submittedAt: daysAgo(12, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-6",
    examId: "exam-civics-1",
    examTitle: "Unit Assessment: Federalism & Democratic Governance",
    subjectName: "Social Studies & Civics",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 23,
    totalMarks: 30,
    percentage: 77,
    passed: true,
    bonusPointsAwarded: 77,
    submittedAt: daysAgo(12, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 7 days ago: Mathematics Advanced Trigonometry
  {
    id: "subm-hist-7",
    examId: "exam-trig-1",
    examTitle: "Weekly Quiz: Trigonometric Identities & Heights and Distances",
    subjectName: "Mathematics",
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentRollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 28,
    totalMarks: 30,
    percentage: 93,
    passed: true,
    bonusPointsAwarded: 93,
    submittedAt: daysAgo(7, 4),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-8",
    examId: "exam-trig-1",
    examTitle: "Weekly Quiz: Trigonometric Identities & Heights and Distances",
    subjectName: "Mathematics",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 22,
    totalMarks: 30,
    percentage: 73,
    passed: true,
    bonusPointsAwarded: 73,
    submittedAt: daysAgo(7, 3),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // Yesterday: English Literature & Grammar
  {
    id: "subm-1",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    subjectName: "English Literature & Composition",
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentRollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {
      "qe-1": "o-2",
      "qe-2": ["o-1"],
      "qe-3": "opt-true"
    },
    score: 30,
    totalMarks: 30,
    percentage: 100,
    passed: true,
    bonusPointsAwarded: 100,
    submittedAt: yesterdayStart,
    cheatingFlagged: false,
    cheatingDetails: {
      violationCount: 0,
      blurTimestamps: []
    },
    rescheduled: false
  },
  {
    id: "subm-2",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    subjectName: "English Literature & Composition",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {
      "qe-1": "o-1",
      "qe-2": ["o-1"],
      "qe-3": "opt-true"
    },
    score: 20,
    totalMarks: 30,
    percentage: 67,
    passed: true,
    bonusPointsAwarded: 67,
    submittedAt: yesterdayStart,
    cheatingFlagged: false,
    cheatingDetails: {
      violationCount: 1,
      blurTimestamps: [yesterdayStart],
      reason: "Temporary focus blur (1 strike)"
    },
    rescheduled: false
  }
];
var studyMaterials = [
  {
    id: "mat-1",
    title: "Standard 10 Physics: Formulas, Newton Laws & Circuit Diagrams",
    description: "Comprehensive revision guide including solved derivations, circuit notation standards, and SI units.",
    subjectId: "sub-phy",
    subjectName: "Physics & Applied Science",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teacher-demo",
    teacherName: "Faculty Teacher",
    type: "file",
    url: "https://images.unsplash.com/photo-1635070041078-e363dbe005cb?w=800&auto=format&fit=crop&q=80",
    fileName: "Std10_Physics_Quick_Derivations_v2.pdf",
    fileSize: "3.4 MB",
    createdAt: "2025-02-15T09:00:00Z"
  },
  {
    id: "mat-2",
    title: "Interactive Circuit Simulator & Lab Demonstrations (MIT Physics)",
    description: "Recommended digital simulation reference link to practice parallel and series resistor configurations.",
    subjectId: "sub-phy",
    subjectName: "Physics & Applied Science",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teacher-demo",
    teacherName: "Faculty Teacher",
    type: "link",
    url: "https://phet.colorado.edu/en/simulations/circuit-construction-kit-dc",
    createdAt: "2025-02-18T11:00:00Z"
  },
  {
    id: "mat-3",
    title: "Shakespearean Context: Venetian Law and Merchant Guilds",
    description: "Historical context reading for Act IV trial scenes and character motivation analysis.",
    subjectId: "sub-eng",
    subjectName: "English Literature & Composition",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-2",
    teacherName: "Mrs. Meera Nair",
    type: "file",
    url: "https://images.unsplash.com/photo-1457369804613-52c61a468e7d?w=800&auto=format&fit=crop&q=80",
    fileName: "Merchant_of_Venice_Critical_Notes.pdf",
    fileSize: "1.8 MB",
    createdAt: "2025-02-22T14:00:00Z"
  }
];
var supportTickets = [
  {
    id: "tkt-101",
    parentId: "usr-parent-demo",
    parentName: "Demo Parent",
    studentId: "usr-student-demo",
    studentName: "Demo Student",
    studentClass: "Standard 10 (SSC) - Division A",
    subject: "Request regarding upcoming Board Practical Schedule & Model Papers",
    category: "General Query",
    message: "Respected Management, we would like to confirm whether the preliminary physics mock exam scheduled this week adheres to the new SSC question pattern. Also, will the teacher provide model answers after the exam closes?",
    status: "In Progress",
    priority: "medium",
    createdAt: "2025-03-01T09:30:00Z",
    updatedAt: "2025-03-02T11:15:00Z",
    replies: [
      {
        id: "rep-1",
        senderId: "usr-teacher-demo",
        senderName: "Faculty Teacher",
        senderRole: "teacher",
        message: "Dear Demo Parent, yes, all questions in the active and upcoming tests strictly conform to the Maharashtra SSC pattern. Complete answer keys and explanations unlock automatically as soon as the test time window concludes.",
        timestamp: "2025-03-02T11:15:00Z"
      }
    ]
  },
  {
    id: "tkt-102",
    parentId: "usr-parent-2",
    parentName: "Mrs. Sunita Patel",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentClass: "Standard 10 (SSC) - Division A",
    subject: "Temporary Broadband Disconnection warning during online unit test",
    category: "Technical Issue",
    message: "Good morning, Rohan noticed an accidental window blur warning strike yesterday when an incoming system notification briefly popped up on his desktop. Could the teacher review this log?",
    status: "Resolved",
    priority: "low",
    createdAt: "2025-02-28T14:20:00Z",
    updatedAt: "2025-03-01T16:00:00Z",
    replies: [
      {
        id: "rep-2",
        senderId: "usr-admin-1",
        senderName: "Dr. R. K. Deshmukh",
        senderRole: "superadmin",
        message: "Dear Mrs. Patel, we reviewed the audit trail. Only 1 momentary warning was logged and his final score of 67% was successfully auto-graded without any penalty or cheating flag. He remains in good standing.",
        timestamp: "2025-03-01T16:00:00Z"
      }
    ]
  }
];
app.post("/api/storage/upload", requireAuth, (req, res) => {
  try {
    const { filename, contentType } = req.body;
    const base64Data = req.body.base64Data || req.body.dataUrl;
    if (!base64Data) {
      return res.status(400).json({ error: "No base64 file data provided" });
    }
    const approxBytes = Math.ceil(base64Data.length * 3 / 4);
    if (approxBytes > 1048576) {
      return res.status(400).json({ error: "File size exceeds 1MB institutional limit (Max 1MB allowed)." });
    }
    const validMimes = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
    const mime = contentType || "image/jpeg";
    if (!validMimes.includes(mime.toLowerCase())) {
      return res.status(400).json({ error: "Only JPG, PNG, and WebP images are allowed." });
    }
    const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, "");
    const buffer = Buffer.from(cleanBase64, "base64");
    const ext = mime.includes("png") ? ".png" : mime.includes("webp") ? ".webp" : ".jpg";
    const cleanName = (filename || `question-diagram-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
    const uniqueFileName = `${cleanName}-${Date.now()}${ext}`;
    const destination = path2.join(UPLOAD_DIR, uniqueFileName);
    fs2.writeFileSync(destination, buffer);
    const publicUrl = `/api/storage/files/${uniqueFileName}`;
    console.log(`[Storage] Uploaded image successfully: ${uniqueFileName} (${buffer.length} bytes)`);
    return res.status(201).json({
      message: "File successfully uploaded to Storage",
      url: publicUrl,
      filename: uniqueFileName,
      size: buffer.length,
      contentType: mime
    });
  } catch (error) {
    console.error("[Storage] Error during file upload:", error);
    return res.status(500).json({ error: "Storage upload failed: " + error.message });
  }
});
app.get("/api/storage/files/:filename", (req, res) => {
  const { filename } = req.params;
  const sanitized = path2.basename(filename);
  const filePath = path2.join(UPLOAD_DIR, sanitized);
  if (!fs2.existsSync(filePath)) {
    return res.status(404).json({ error: "Requested file not found in storage bucket." });
  }
  const ext = path2.extname(sanitized).toLowerCase();
  let mime = "image/jpeg";
  if (ext === ".png") mime = "image/png";
  if (ext === ".webp") mime = "image/webp";
  res.setHeader("Content-Type", mime);
  return res.sendFile(filePath);
});
app.delete("/api/storage/files/:filename", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { filename } = req.params;
  const sanitized = path2.basename(filename);
  const filePath = path2.join(UPLOAD_DIR, sanitized);
  if (fs2.existsSync(filePath)) {
    try {
      fs2.unlinkSync(filePath);
      return res.json({ message: "File deleted from storage" });
    } catch (err) {
      return res.status(500).json({ error: "Failed to delete file from storage: " + err.message });
    }
  }
  return res.status(404).json({ error: "File not found in storage" });
});
var DATA_DIR = path2.join(process.cwd(), "data");
var STATE_FILE = process.env.DB_FILE ? path2.resolve(process.env.DB_FILE) : path2.join(DATA_DIR, "nexus_school_db.json");
var examAttempts = [];
function getSystemStatePayload() {
  return {
    academicYears,
    classes,
    divisions,
    subjects,
    classSubjects,
    users,
    questionBank,
    loginAudits,
    cheatingAudits,
    deletedCredentialAudits,
    schoolNotices,
    academicConfig,
    appNotifications,
    exams,
    submissions,
    studyMaterials,
    supportTickets,
    examAttempts
  };
}
function applyLoadedState(loaded) {
  if (!loaded || typeof loaded !== "object") return;
  if (Array.isArray(loaded.academicYears) && loaded.academicYears.length > 0) academicYears = loaded.academicYears;
  if (Array.isArray(loaded.classes) && loaded.classes.length > 0) classes = loaded.classes;
  if (Array.isArray(loaded.divisions) && loaded.divisions.length > 0) divisions = loaded.divisions;
  if (Array.isArray(loaded.subjects) && loaded.subjects.length > 0) subjects = loaded.subjects;
  if (Array.isArray(loaded.classSubjects) && loaded.classSubjects.length > 0) classSubjects = loaded.classSubjects;
  if (Array.isArray(loaded.users) && loaded.users.length > 0) {
    users = loaded.users.filter((u) => u && u.username !== "theoneandonlyking999" && u.id !== "usr-admin-owner" && !(u.email && u.email.includes("theoneandonlyking999")));
  }
  if (Array.isArray(loaded.questionBank) && loaded.questionBank.length > 0) questionBank = loaded.questionBank;
  if (Array.isArray(loaded.loginAudits)) loginAudits = loaded.loginAudits;
  if (Array.isArray(loaded.cheatingAudits)) cheatingAudits = loaded.cheatingAudits;
  if (Array.isArray(loaded.deletedCredentialAudits)) deletedCredentialAudits = loaded.deletedCredentialAudits;
  if (Array.isArray(loaded.schoolNotices) && loaded.schoolNotices.length > 0) schoolNotices = loaded.schoolNotices;
  if (loaded.academicConfig) academicConfig = loaded.academicConfig;
  if (Array.isArray(loaded.appNotifications)) appNotifications = loaded.appNotifications;
  if (Array.isArray(loaded.exams) && loaded.exams.length > 0) exams = loaded.exams;
  if (Array.isArray(loaded.submissions) && loaded.submissions.length > 0) submissions = loaded.submissions;
  if (Array.isArray(loaded.studyMaterials) && loaded.studyMaterials.length > 0) studyMaterials = loaded.studyMaterials;
  if (Array.isArray(loaded.supportTickets) && loaded.supportTickets.length > 0) supportTickets = loaded.supportTickets;
  if (Array.isArray(loaded.examAttempts)) examAttempts = loaded.examAttempts;
}
function saveStateToDisk() {
  const payload = getSystemStatePayload();
  try {
    const stateDir = path2.dirname(STATE_FILE);
    if (!fs2.existsSync(stateDir)) {
      fs2.mkdirSync(stateDir, { recursive: true });
    }
    const serialized = JSON.stringify(payload, null, 2);
    const tmpFile = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs2.writeFileSync(tmpFile, serialized, "utf-8");
    try {
      fs2.renameSync(tmpFile, STATE_FILE);
    } catch {
      fs2.writeFileSync(STATE_FILE, serialized, "utf-8");
      try {
        fs2.unlinkSync(tmpFile);
      } catch {
      }
    }
  } catch (err) {
    console.error("Failed to save state to disk:", err.message);
  }
  if (isDatabaseConfigured()) {
    saveStateToPostgres(payload).catch((err) => {
      console.warn("[DB] Supabase async sync error:", err.message);
    });
  }
}
function loadStateFromDisk() {
  try {
    if (fs2.existsSync(STATE_FILE)) {
      const raw = fs2.readFileSync(STATE_FILE, "utf-8");
      const loaded = JSON.parse(raw);
      applyLoadedState(loaded);
      console.log("\u2705 Loaded state from local disk cache.");
    } else {
      saveStateToDisk();
      console.log("\u2705 Initialized state on local disk cache.");
    }
  } catch (err) {
    console.warn("Could not load persistent state from disk:", err.message);
  }
}
loadStateFromDisk();
async function initCloudDatabasePersistence() {
  if (isDatabaseConfigured()) {
    try {
      console.log("[DB] Connecting to Supabase Cloud PostgreSQL...");
      const cloudPayload = await loadStateFromPostgres();
      if (cloudPayload) {
        applyLoadedState(cloudPayload);
        ensureHashedPasswords();
        console.log("\u2705 [DB] Successfully hydrated persistent examination state from Supabase PostgreSQL!");
      } else {
        console.log("[DB] No previous state in Supabase. Initializing database with current system records...");
        await saveStateToPostgres(getSystemStatePayload());
        console.log("\u2705 [DB] Initial state synced to Supabase PostgreSQL successfully.");
      }
    } catch (err) {
      console.warn("[DB] Failed initializing state from Supabase:", err.message);
    }
  }
}
initCloudDatabasePersistence();
function ensureHashedPasswords() {
  let modified = false;
  let hasRawStored = false;
  for (const u of users) {
    if (u.rawPassword) {
      hasRawStored = true;
      break;
    }
  }
  if (hasRawStored && fs2.existsSync(STATE_FILE)) {
    try {
      const purgeBackup = path2.join(path2.dirname(STATE_FILE), `nexus_school_db.pre-plaintext-purge-${Date.now()}.json`);
      fs2.copyFileSync(STATE_FILE, purgeBackup);
      console.log(`[Security] Safe backup before purging plaintext passwords created at: ${purgeBackup}`);
    } catch (e) {
      console.warn("[Security] Could not create pre-plaintext-purge backup:", e.message);
    }
  }
  for (const u of users) {
    const defaultPlain = SEED_PASSWORDS[u.username] || u.email && SEED_PASSWORDS[u.email] || getRoleDefaultPassword(u.role);
    if (!u.password || typeof u.password !== "string" || u.password.trim().length === 0) {
      u.password = bcrypt.hashSync(defaultPlain, 10);
      u.mustChangePassword = true;
      modified = true;
    } else if (!u.password.startsWith("$2a$") && !u.password.startsWith("$2b$") && !u.password.startsWith("$2y$")) {
      const plain = u.password.trim();
      u.password = bcrypt.hashSync(plain, 10);
      u.mustChangePassword = true;
      modified = true;
    }
    if (u.rawPassword) {
      delete u.rawPassword;
      modified = true;
    }
  }
  if (modified) {
    saveStateToDisk();
  }
}
ensureHashedPasswords();
app.use((req, res, next) => {
  if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method) && req.path.startsWith("/api/")) {
    res.on("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        saveStateToDisk();
      }
    });
  }
  next();
});
function publicUser(u) {
  if (!u) return null;
  const { password, rawPassword, ...rest } = u;
  return rest;
}
function generateSecureTemporaryPassword() {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*";
  const bytes = crypto.randomBytes(16);
  let result = "";
  for (let i = 0; i < 16; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      const user = users.find((u) => u.id === payload.sub);
      if (user) {
        req.user = user;
        return next();
      }
    } catch (err) {
    }
  }
  const userIdHeader = req.headers["x-user-id"] || req.headers["x-userid"];
  if (userIdHeader) {
    const user = users.find((u) => u.id === userIdHeader || u.username === userIdHeader || u.email === userIdHeader);
    if (user) {
      req.user = user;
      return next();
    }
  }
  return res.status(401).json({ error: "Authentication required" });
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: "Forbidden: Insufficient privileges" });
    }
    next();
  };
}
function getTeacherAssignedClassIds(teacher) {
  const assigned = /* @__PURE__ */ new Set();
  if (teacher && Array.isArray(teacher.assignedSubjects)) {
    teacher.assignedSubjects.forEach((asg) => {
      if (asg.classId) assigned.add(asg.classId);
    });
  }
  return assigned;
}
function canTeacherAccessClass(user, classId) {
  if (!user) return false;
  if (user.role === "superadmin") return true;
  if (user.role !== "teacher") return false;
  const assigned = getTeacherAssignedClassIds(user);
  if (assigned.size === 0) return true;
  return assigned.has(classId);
}
function canParentAccessStudent(user, student) {
  if (!user || !student) return false;
  if (user.role === "superadmin" || user.role === "teacher") return true;
  if (user.role !== "parent") return false;
  return student.parentId === user.id || Array.isArray(user.childrenIds) && user.childrenIds.includes(student.id);
}
function canStudentTakeExam(student, exam) {
  if (!student || student.role !== "student") {
    return { allowed: false, status: 403, error: "Only enrolled students can take examinations" };
  }
  if (!exam) {
    return { allowed: false, status: 404, error: "Exam not found" };
  }
  if (exam.status !== "published") {
    return { allowed: false, status: 403, error: "Exam is not published or is still in draft state" };
  }
  const now2 = /* @__PURE__ */ new Date();
  if (exam.startTime && now2 < new Date(exam.startTime)) {
    return { allowed: false, status: 403, error: "Exam time window has not opened yet" };
  }
  if (exam.endTime && now2 > new Date(exam.endTime)) {
    return { allowed: false, status: 403, error: "Exam time window has expired" };
  }
  const matchesClass = !exam.classId || exam.classId === student.classId || exam.targetClassId === student.classId;
  const matchesDiv = !exam.divisionId || exam.divisionId === "all" || exam.targetDivisionId === "all" || exam.divisionId === student.divisionId || exam.targetDivisionId === student.divisionId;
  if (!matchesClass || !matchesDiv) {
    return { allowed: false, status: 403, error: "Exam is not assigned to your class and division" };
  }
  const alreadySubmitted = submissions.some((s) => s.examId === exam.id && s.studentId === student.id && !s.rescheduled);
  if (alreadySubmitted) {
    return { allowed: false, status: 403, error: "You have already submitted this exam" };
  }
  return { allowed: true, status: 200 };
}
var loginRateLimits = /* @__PURE__ */ new Map();
function isLoginRateLimited(key) {
  const now2 = Date.now();
  const record = loginRateLimits.get(key);
  if (!record) return false;
  if (now2 > record.resetAt) {
    loginRateLimits.delete(key);
    return false;
  }
  return record.count >= 5;
}
function recordFailedLoginAttempt(key) {
  const now2 = Date.now();
  const record = loginRateLimits.get(key);
  if (!record || now2 > record.resetAt) {
    loginRateLimits.set(key, { count: 1, resetAt: now2 + 15 * 60 * 1e3 });
  } else {
    record.count += 1;
  }
}
function clearLoginRateLimit(key) {
  loginRateLimits.delete(key);
}
function checkUserPassword(u, plainPassword) {
  if (!u || !plainPassword || typeof plainPassword !== "string") return false;
  const trimmed = plainPassword.trim();
  if (u.password && typeof u.password === "string") {
    if (u.password.startsWith("$2a$") || u.password.startsWith("$2b$") || u.password.startsWith("$2y$")) {
      try {
        if (bcrypt.compareSync(plainPassword, u.password) || bcrypt.compareSync(trimmed, u.password)) {
          return true;
        }
      } catch {
      }
      return false;
    }
  }
  if (u.password && (u.password === plainPassword || u.password === trimmed)) {
    u.password = bcrypt.hashSync(trimmed, 10);
    delete u.rawPassword;
    saveStateToDisk();
    return true;
  }
  const expectedSeed = SEED_PASSWORDS[u.username] || u.email && SEED_PASSWORDS[u.email] || getRoleDefaultPassword(u.role);
  if (!u.password && trimmed === expectedSeed) {
    u.password = bcrypt.hashSync(trimmed, 10);
    delete u.rawPassword;
    saveStateToDisk();
    return true;
  }
  return false;
}
var handleLogin = (req, res) => {
  const { username, email, identifier, password } = req.body || {};
  let lookup = (username || email || identifier || "").trim().toLowerCase();
  const clientIp = req.ip || req.socket.remoteAddress || "127.0.0.1";
  const rateLimitKey = `${lookup}:${clientIp}`;
  if (isLoginRateLimited(rateLimitKey)) {
    return res.status(429).json({ error: "Too many failed login attempts. Please try again after 15 minutes." });
  }
  const genericError = "Invalid institutional credentials";
  if (!lookup || !password || typeof password !== "string" || password.trim().length === 0) {
    recordFailedLoginAttempt(rateLimitKey);
    return res.status(401).json({ error: genericError });
  }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const isExplicitEmail = Boolean(email && typeof email === "string" && email.trim().length > 0);
  if (isExplicitEmail || lookup.includes("@")) {
    if (!emailRegex.test(lookup)) {
      return res.status(400).json({ error: "Invalid email format. Please provide a valid email address (e.g. user@domain.tld)" });
    }
  }
  if (lookup === "student" || lookup === "rohan") lookup = "student.demo";
  else if (lookup === "teacher" || lookup === "sharma") lookup = "teacher.demo";
  else if (lookup === "admin" || lookup === "principal" || lookup === "director") lookup = "admin";
  else if (lookup === "parent") lookup = "parent.demo";
  else if (lookup === "aarav") lookup = "student.demo";
  const cleanDigits = lookup.replace(/\D/g, "");
  const cleanAlphanum = lookup.replace(/[^a-z0-9]/g, "");
  const candidateUsers = users.filter((u) => {
    if (u.username) {
      const uLower = u.username.toLowerCase();
      if (uLower === lookup) return true;
      if (uLower === `student.${lookup}` || uLower === `teacher.${lookup}` || uLower === `parent.${lookup}`) return true;
      if (uLower.replace(/^(student|teacher|parent|admin)\./, "") === lookup) return true;
      if (uLower.replace(/[^a-z0-9]/g, "") === cleanAlphanum && cleanAlphanum.length >= 3) return true;
    }
    if (u.email && u.email.toLowerCase() === lookup) return true;
    if (u.rollNo) {
      const rLower = u.rollNo.toLowerCase();
      if (rLower === lookup) return true;
      if (cleanDigits.length >= 2 && rLower.replace(/\D/g, "") === cleanDigits) return true;
      if (rLower.replace(/[^a-z0-9]/g, "") === cleanAlphanum) return true;
    }
    if (u.employeeId) {
      const eLower = u.employeeId.toLowerCase();
      if (eLower === lookup) return true;
      if (eLower.replace(/[^a-z0-9]/g, "") === cleanAlphanum) return true;
    }
    if (u.id && u.id.toLowerCase() === lookup) return true;
    if (cleanDigits.length >= 7 && u.phone && u.phone.replace(/\D/g, "").includes(cleanDigits)) return true;
    if (u.name && u.name.toLowerCase() === lookup) return true;
    if (u.name && lookup.length >= 4 && u.name.toLowerCase().includes(lookup)) return true;
    return false;
  });
  const user = candidateUsers.find((c) => checkUserPassword(c, password)) || candidateUsers[0];
  if (!user) {
    recordFailedLoginAttempt(rateLimitKey);
    loginAudits.unshift({
      id: `log-${Date.now()}`,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      userName: lookup,
      role: "unauthenticated",
      identifier: lookup,
      ipAddress: clientIp,
      userAgent: req.headers["user-agent"] || "Browser Client",
      status: "Failed",
      failureReason: "Invalid credentials"
    });
    return res.status(401).json({ error: genericError });
  }
  const match = checkUserPassword(user, password);
  if (!match) {
    recordFailedLoginAttempt(rateLimitKey);
    loginAudits.unshift({
      id: `log-${Date.now()}`,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      userId: user.id,
      userName: user.name,
      role: user.role,
      identifier: lookup,
      ipAddress: clientIp,
      userAgent: req.headers["user-agent"] || "Browser Client",
      status: "Failed",
      failureReason: "Invalid credentials"
    });
    return res.status(401).json({ error: genericError });
  }
  const { expectedRole } = req.body || {};
  const allowedPortalRoles = ["student", "teacher", "superadmin", "parent"];
  if (expectedRole && typeof expectedRole === "string" && allowedPortalRoles.includes(expectedRole)) {
    if (user.role !== expectedRole) {
      recordFailedLoginAttempt(rateLimitKey);
      loginAudits.unshift({
        id: `log-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        userId: user.id,
        userName: user.name,
        role: user.role,
        identifier: lookup,
        ipAddress: clientIp,
        userAgent: req.headers["user-agent"] || "Browser Client",
        status: "Failed",
        failureReason: `Wrong portal: credentials belong to role "${user.role}", attempted "${expectedRole}"`
      });
      return res.status(403).json({ error: "Invalid credentials for this portal." });
    }
  }
  clearLoginRateLimit(rateLimitKey);
  loginAudits.unshift({
    id: `log-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    userId: user.id,
    userName: user.name,
    role: user.role,
    identifier: user.username || user.rollNo || user.employeeId || user.email,
    ipAddress: clientIp,
    userAgent: req.headers["user-agent"] || "Browser Client",
    status: "Success"
  });
  const token = jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: "8h" });
  return res.json({
    success: true,
    token,
    user: publicUser(user),
    customClaims: {
      role: user.role,
      school: "Nexus Ranaji English School",
      classId: user.classId || null,
      divisionId: user.divisionId || null
    }
  });
};
app.post("/api/auth/login", handleLogin);
app.post("/api/auth/student/login", handleLogin);
app.post("/api/auth/faculty/login", handleLogin);
app.get("/api/auth/me", requireAuth, (req, res) => {
  return res.json({ user: publicUser(req.user) });
});
app.get(["/api/auth/public-users", "/api/users/public"], (req, res) => {
  return res.json({
    users: []
  });
});
app.post("/api/auth/change-password", requireAuth, (req, res) => {
  const { currentPassword, oldPassword, newPassword } = req.body || {};
  const effectiveCurrent = (currentPassword || oldPassword || "").trim();
  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
    return res.status(400).json({ error: "New password must be at least 8 characters long." });
  }
  if (req.user.username && newPassword.toLowerCase() === req.user.username.toLowerCase()) {
    return res.status(400).json({ error: "New password cannot be equal to your username." });
  }
  if (req.user.password) {
    if (!effectiveCurrent || !checkUserPassword(req.user, effectiveCurrent)) {
      return res.status(401).json({ error: "Current password is incorrect." });
    }
  }
  const newHash = bcrypt.hashSync(newPassword, 12);
  const now2 = (/* @__PURE__ */ new Date()).toISOString();
  req.user.password = newHash;
  delete req.user.rawPassword;
  req.user.mustChangePassword = false;
  req.user.passwordChangedAt = now2;
  const targetIdx = users.findIndex((u) => u.id === req.user.id);
  if (targetIdx !== -1) {
    users[targetIdx].password = newHash;
    delete users[targetIdx].rawPassword;
    users[targetIdx].mustChangePassword = false;
    users[targetIdx].passwordChangedAt = now2;
  }
  saveStateToDisk();
  return res.json({ success: true, message: "Password updated successfully.", user: publicUser(req.user) });
});
app.get("/api/auth/users", requireAuth, requireRole("superadmin"), (req, res) => {
  const sanitizedUsers = users.map((u) => publicUser(u));
  const { items, pagination } = paginateArray(sanitizedUsers, req, 2e3, 5e3);
  return res.json({ users: items, pagination, total: pagination.total });
});
app.get("/api/admin/credentials", requireAuth, requireRole("superadmin"), (req, res) => {
  const sanitizedUsers = users.map((u) => publicUser(u));
  const { items, pagination } = paginateArray(sanitizedUsers, req, 2e3, 5e3);
  return res.json({ users: items, pagination, total: pagination.total });
});
var getNormalizedLogins = () => loginAudits.map((l) => ({
  ...l,
  status: l.status ? l.status.toLowerCase() : "success",
  email: l.email || l.identifier || `${(l.userName || "user").replace(/\s+/g, ".").toLowerCase()}@nexusrana.edu`,
  userName: l.userName || l.name || "Institutional User"
}));
var getNormalizedDeletions = () => deletedCredentialAudits.map((d) => ({
  ...d,
  deletedUserName: d.deletedUserName || d.name || "Institutional Account",
  deletedRole: d.deletedRole || d.role || "user",
  deletedUserEmail: d.deletedUserEmail || d.identifier || "Removed Identifier",
  deletedByAdminName: d.deletedByAdminName || d.deletedBy || "System Administrator",
  reason: d.reason || "Institutional compliance purge"
}));
app.get(["/api/admin/audits", "/api/admin/audit"], requireAuth, requireRole("superadmin"), (req, res) => {
  const combined = [
    ...getNormalizedLogins().map((l) => ({ ...l, auditType: "login" })),
    ...cheatingAudits.map((c) => ({ ...c, auditType: "cheating" })),
    ...getNormalizedDeletions().map((d) => ({ ...d, auditType: "deletion" }))
  ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const { items, pagination } = paginateArray(combined, req);
  res.json({ audits: items, items, pagination, total: pagination.total });
});
app.get(["/api/admin/audits/logins", "/api/admin/audit/logins"], requireAuth, requireRole("superadmin"), (req, res) => {
  const { items, pagination } = paginateArray(getNormalizedLogins(), req);
  res.json({ logins: items, audits: items, pagination, total: pagination.total });
});
app.get(["/api/admin/audits/cheating", "/api/admin/audit/cheating"], requireAuth, requireRole("superadmin"), (req, res) => {
  const { items, pagination } = paginateArray(cheatingAudits, req);
  res.json({ cheatingAudits: items, audits: items, cheatingEvents: items, pagination, total: pagination.total });
});
app.get(["/api/admin/audits/deleted-credentials", "/api/admin/audit/deletions"], requireAuth, requireRole("superadmin"), (req, res) => {
  const { items, pagination } = paginateArray(getNormalizedDeletions(), req);
  res.json({ deletedAudits: items, audits: items, deletions: items, pagination, total: pagination.total });
});
app.get("/api/admin/audits/key-health", requireAuth, requireRole("superadmin"), (req, res) => {
  res.json({
    poolStatus: geminiPool.getPoolStatus(),
    healthLogs: geminiPool.getKeyHealthLogs()
  });
});
app.post(["/api/admin/create-credential", "/api/auth/users", "/api/admin/credentials"], requireAuth, requireRole("superadmin"), (req, res) => {
  const {
    name,
    phone,
    email,
    role,
    username,
    password,
    classId,
    divisionId,
    rollNo,
    parentId,
    parentName,
    parentPhone,
    employeeId,
    assignedSubjects
  } = req.body;
  if (!name || !role) {
    return res.status(400).json({ error: "Full Name and Role are required." });
  }
  const validRoles = ["superadmin", "teacher", "student", "parent"];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: "Invalid user role specified" });
  }
  const finalPhone = (phone || "").trim();
  let cleanUsername = (username || "").trim();
  if (!cleanUsername) {
    const cleanName = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    const base = `${role.slice(0, 3)}_${cleanName.slice(0, 8)}`;
    cleanUsername = `${base}_${Math.floor(100 + Math.random() * 900)}`;
    let attempts = 0;
    while (users.some((x) => x.username && x.username.toLowerCase() === cleanUsername.toLowerCase()) && attempts < 15) {
      cleanUsername = `${base}_${Math.floor(100 + Math.random() * 900)}`;
      attempts++;
    }
    if (attempts >= 15) {
      cleanUsername = `${base}_${Date.now().toString(36).slice(-5)}`;
    }
  }
  if (password !== void 0 && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters long." });
  }
  const rawPassword = (password || "").trim() || generateSecureTemporaryPassword();
  const hashedPassword = bcrypt.hashSync(rawPassword, 10);
  if (role === "student") {
    if (!classId || !divisionId || !rollNo) {
      return res.status(400).json({ error: "Class, Division, and Roll Number are compulsory for students." });
    }
  }
  const finalEmployeeId = employeeId && String(employeeId).trim() ? String(employeeId).trim() : role === "teacher" || role === "superadmin" ? `NRES-${role === "superadmin" ? "ADM" : "FAC"}-${Math.floor(100 + Math.random() * 900)}` : void 0;
  let finalEmail = (email || "").trim();
  if (finalEmail) {
    const existing = users.find((u) => u.email && u.email.toLowerCase() === finalEmail.toLowerCase());
    if (existing) {
      return res.status(409).json({ error: `A user with email ${finalEmail} already exists` });
    }
  }
  const existingUsername = users.find((u) => u.username && u.username.toLowerCase() === cleanUsername.toLowerCase());
  if (existingUsername) {
    return res.status(409).json({ error: `Username "${cleanUsername}" is already taken.` });
  }
  const prefix = role === "superadmin" ? "admin" : role === "teacher" ? "teach" : role === "student" ? "stud" : "parent";
  const newId = `usr-${prefix}-${Date.now().toString().slice(-5)}`;
  const newUser = {
    id: newId,
    name: name.trim(),
    email: finalEmail || void 0,
    role,
    phone: finalPhone || void 0,
    username: cleanUsername,
    password: hashedPassword,
    mustChangePassword: false,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    bonusPoints: role === "student" ? 100 : void 0
  };
  let createdParentInfo = null;
  if (role === "superadmin") {
    newUser.employeeId = finalEmployeeId;
  } else if (role === "student") {
    newUser.classId = classId;
    newUser.divisionId = divisionId;
    newUser.rollNo = rollNo.trim();
    let resolvedParentId = parentId || void 0;
    const pName = (req.body.parentName || parentName || "").trim();
    const pPhone = (req.body.parentPhone || parentPhone || "").replace(/\D/g, "");
    if (!resolvedParentId && pName && pPhone.length >= 7) {
      const pLast10 = pPhone.length > 10 ? pPhone.slice(-10) : pPhone;
      const existingParent = users.find((u) => {
        if (u.role !== "parent" || !u.phone) return false;
        const uDigits = u.phone.replace(/\D/g, "");
        const uLast10 = uDigits.length > 10 ? uDigits.slice(-10) : uDigits;
        return uDigits.includes(pPhone) || pPhone.includes(uDigits) || pLast10.length >= 7 && uLast10 === pLast10;
      });
      if (existingParent) {
        resolvedParentId = existingParent.id;
      } else {
        const cleanParentName = pName;
        const parentBase = `parent.${cleanParentName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "guardian"}`;
        let parentUsername = parentBase;
        let attempts = 0;
        while (users.some((x) => x.username && x.username.toLowerCase() === parentUsername.toLowerCase()) && attempts < 15) {
          parentUsername = `${parentBase}${Math.floor(100 + Math.random() * 900)}`;
          attempts++;
        }
        const parentRawPass = generateSecureTemporaryPassword();
        const parentHashed = bcrypt.hashSync(parentRawPass, 10);
        const parentNewId = `usr-parent-${Date.now().toString().slice(-5)}`;
        const newParent = {
          id: parentNewId,
          name: cleanParentName,
          role: "parent",
          phone: req.body.parentPhone || parentPhone || pPhone,
          username: parentUsername,
          password: parentHashed,
          mustChangePassword: false,
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          childrenIds: []
        };
        users.push(newParent);
        resolvedParentId = parentNewId;
        createdParentInfo = {
          id: parentNewId,
          name: cleanParentName,
          username: parentUsername,
          password: parentRawPass
        };
      }
    }
    newUser.parentId = resolvedParentId;
    if (resolvedParentId) {
      const p = users.find((u) => u.id === resolvedParentId);
      if (p) {
        p.childrenIds = p.childrenIds || [];
        if (!p.childrenIds.includes(newId)) p.childrenIds.push(newId);
      }
    }
  } else if (role === "teacher") {
    newUser.employeeId = finalEmployeeId;
    newUser.assignedSubjects = assignedSubjects || [];
  } else if (role === "parent") {
    newUser.childrenIds = [];
  }
  users.push(newUser);
  saveStateToDisk();
  return res.status(201).json({
    message: "User credential generated successfully",
    user: {
      ...publicUser(newUser),
      password: rawPassword,
      rawPassword
    },
    temporaryPassword: rawPassword,
    rawPassword,
    username: cleanUsername,
    ...createdParentInfo ? { parentCreated: createdParentInfo } : {}
  });
});
app.post("/api/admin/credentials/bulk", requireAuth, requireRole("superadmin"), (req, res) => {
  const rawUsers = req.body.users || req.body.credentials;
  if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
    return res.status(400).json({ error: "Users or credentials array is required and must not be empty" });
  }
  const createdList = [];
  const skippedDuplicates = [];
  const resolveClassId = (rawClassId, rawClassName) => {
    if (rawClassId) {
      const byId = classes.find((c) => c.id === rawClassId);
      if (byId) return byId.id;
    }
    if (rawClassName) {
      const name = String(rawClassName).toLowerCase().trim();
      let found = classes.find((c) => c.name.toLowerCase() === name || c.id === name);
      if (found) return found.id;
      found = classes.find((c) => {
        const cn = c.name.toLowerCase();
        return cn.includes(name) || name.includes(cn.replace(/\s*\(.*\)\s*/g, "").trim());
      });
      if (found) return found.id;
    }
    return null;
  };
  const resolveDivisionId = (rawDivId, rawDivName, classId) => {
    if (rawDivId) {
      const byId = divisions.find((d) => d.id === rawDivId);
      if (byId) return byId.id;
    }
    if (rawDivName) {
      const name = String(rawDivName).toLowerCase().trim();
      let candidates = divisions;
      if (classId) candidates = divisions.filter((d) => d.classId === classId);
      let found = candidates.find((d) => d.name.toLowerCase() === name || d.id === name);
      if (found) return found.id;
      found = candidates.find((d) => d.name.toLowerCase().includes(name) || name.includes(d.name.toLowerCase()));
      if (found) return found.id;
    }
    return null;
  };
  const generateUniqueUsername = (role, cleanName, preferred) => {
    let base = (preferred || "").trim();
    if (!base) {
      base = `${role}.${cleanName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}`;
    }
    let candidate = base;
    let attempts = 0;
    while (users.some((x) => x.username && x.username.toLowerCase() === candidate.toLowerCase()) || createdList.some((x) => x.username && x.username.toLowerCase() === candidate.toLowerCase())) {
      attempts++;
      candidate = `${base}${Math.floor(100 + Math.random() * 900)}`;
      if (attempts > 20) {
        candidate = `${base}_${Date.now().toString(36).slice(-4)}`;
        break;
      }
    }
    return candidate;
  };
  rawUsers.forEach((u, idx) => {
    const role = (u.role || "student").toLowerCase();
    const validRoles = ["superadmin", "teacher", "student", "parent"];
    const cleanName = (u.name || "").trim();
    if (!cleanName) {
      skippedDuplicates.push({ name: u.name || "(empty)", username: u.username || "", reason: "Full Name is required" });
      return;
    }
    if (!validRoles.includes(role)) {
      skippedDuplicates.push({ name: cleanName, username: u.username || "", reason: `Invalid role: ${role}` });
      return;
    }
    const cleanUsername = generateUniqueUsername(role, cleanName, u.username);
    let classId = null;
    let divisionId = null;
    let rollNo;
    let employeeId;
    if (role === "student") {
      classId = resolveClassId(u.classId, u.className || u["Class Name"]);
      divisionId = resolveDivisionId(u.divisionId, u.divisionName || u["Division Name"], classId);
      rollNo = (u.rollNo || u["Roll Number"] || "").trim() || void 0;
      if (!classId) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: "Class could not be resolved (provide Class Name or classId matching existing classes)" });
        return;
      }
      if (!divisionId) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: "Division could not be resolved (provide Division Name or divisionId matching existing divisions)" });
        return;
      }
      if (!rollNo) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: "Roll Number is compulsory for students" });
        return;
      }
    }
    if (role === "teacher" || role === "superadmin") {
      employeeId = (u.employeeId || u["Employee ID"] || "").trim() || `NRES-${role === "superadmin" ? "ADM" : "FAC"}-${Math.floor(100 + Math.random() * 900)}`;
    }
    const prefix = role === "superadmin" ? "admin" : role === "teacher" ? "teach" : role === "student" ? "stud" : "parent";
    const newId = `usr-${prefix}-${Date.now().toString().slice(-6)}${idx}`;
    const rawPass = u.password && typeof u.password === "string" && u.password.trim().length >= 6 ? u.password.trim() : generateSecureTemporaryPassword();
    const defaultPassword = bcrypt.hashSync(rawPass, 12);
    const newUser = {
      id: newId,
      name: cleanName,
      email: (u.email || "").trim() || void 0,
      role,
      phone: (u.phone || u["Phone Number"] || "").trim() || void 0,
      username: cleanUsername,
      password: defaultPassword,
      mustChangePassword: false,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      bonusPoints: role === "student" ? 100 : void 0
    };
    if (role === "superadmin" || role === "teacher") {
      newUser.employeeId = employeeId;
      if (role === "teacher") newUser.assignedSubjects = u.assignedSubjects || [];
    } else if (role === "student") {
      newUser.classId = classId;
      newUser.divisionId = divisionId;
      newUser.rollNo = rollNo;
      if (u.parentId) newUser.parentId = u.parentId;
    } else if (role === "parent") {
      newUser.childrenIds = Array.isArray(u.childrenIds) ? u.childrenIds : [];
    }
    users.push(newUser);
    createdList.push({ user: newUser, rawPass });
  });
  saveStateToDisk();
  res.status(201).json({
    message: `Processed bulk credentials: ${createdList.length} created, ${skippedDuplicates.length} skipped`,
    importedCount: createdList.length,
    users: createdList.map(({ user: u, rawPass }) => ({
      ...publicUser(u),
      password: rawPass,
      rawPassword: rawPass
    })),
    skippedDuplicates
  });
});
app.put(["/api/admin/credentials/:id", "/api/auth/users/:id"], requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User credential not found" });
  }
  const current = users[index];
  const {
    name,
    phone,
    email,
    username,
    password,
    role,
    rollNo,
    employeeId,
    classId,
    divisionId,
    assignedSubjects,
    parentId,
    childrenIds,
    bonusPoints
  } = req.body;
  const updatedUser = {
    ...current,
    ...name !== void 0 && { name: name.trim() },
    ...phone !== void 0 && { phone: phone.trim() },
    ...email !== void 0 && { email: email.trim() || void 0 },
    ...username !== void 0 && { username: username.trim() },
    ...role !== void 0 && { role },
    ...rollNo !== void 0 && { rollNo: rollNo.trim() },
    ...employeeId !== void 0 && { employeeId: employeeId.trim() },
    ...classId !== void 0 && { classId },
    ...divisionId !== void 0 && { divisionId },
    ...assignedSubjects !== void 0 && { assignedSubjects },
    ...parentId !== void 0 && { parentId },
    ...childrenIds !== void 0 && { childrenIds },
    ...bonusPoints !== void 0 && { bonusPoints: Number(bonusPoints) }
  };
  let updatedPlainPassword;
  if (password && typeof password === "string" && password.trim().length > 0) {
    const cleanPwd = password.trim();
    if (cleanPwd.length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters long." });
    }
    updatedUser.password = bcrypt.hashSync(cleanPwd, 12);
    delete updatedUser.rawPassword;
    updatedUser.mustChangePassword = false;
    updatedPlainPassword = cleanPwd;
  }
  delete updatedUser.avatarUrl;
  if (updatedUser.role === "student" && parentId !== void 0) {
    if (current.parentId && current.parentId !== parentId) {
      const prevParent = users.find((u) => u.id === current.parentId);
      if (prevParent && prevParent.childrenIds) {
        prevParent.childrenIds = prevParent.childrenIds.filter((cid) => cid !== id);
      }
    }
    if (parentId) {
      const newParent = users.find((u) => u.id === parentId);
      if (newParent) {
        newParent.childrenIds = newParent.childrenIds || [];
        if (!newParent.childrenIds.includes(id)) {
          newParent.childrenIds.push(id);
        }
      }
    }
  }
  users[index] = updatedUser;
  saveStateToDisk();
  return res.json({
    message: "User credential updated successfully",
    user: {
      ...publicUser(updatedUser),
      ...updatedPlainPassword ? { password: updatedPlainPassword, rawPassword: updatedPlainPassword } : {}
    }
  });
});
app.delete(["/api/admin/credentials/:id", "/api/auth/users/:id"], requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User not found" });
  }
  if (id === req.user.id) {
    return res.status(400).json({ error: "Cannot delete your own administrative account" });
  }
  const user = users[index];
  if (user.role === "superadmin" && users.filter((u) => u.role === "superadmin").length <= 1) {
    return res.status(400).json({ error: "Cannot delete the only remaining superadmin account" });
  }
  deletedCredentialAudits.unshift({
    id: `del-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    deletedUserId: user.id,
    deletedUserName: user.name,
    role: user.role,
    identifier: user.rollNo || user.employeeId || user.phone || user.username || user.email,
    deletedBy: `${req.user.name} (${req.user.role})`,
    reason: req.body?.reason || "Super Admin management action"
  });
  if (deletedCredentialAudits.length > 50) deletedCredentialAudits.pop();
  if (user.role === "student" && user.parentId) {
    const parent = users.find((u) => u.id === user.parentId);
    if (parent && parent.childrenIds) {
      parent.childrenIds = parent.childrenIds.filter((cid) => cid !== user.id);
    }
  }
  if (user.role === "parent" && Array.isArray(user.childrenIds)) {
    for (const childId of user.childrenIds) {
      const child = users.find((u) => u.id === childId);
      if (child) {
        child.parentId = void 0;
      }
    }
  }
  users.splice(index, 1);
  return res.json({ message: "User credential permanently deleted from the institution", deletedUserId: id });
});
var handleGetClasses = (req, res) => {
  res.json({ classes, divisions, subjects, classSubjects, academicYears });
};
app.get("/api/teacher/classes", handleGetClasses);
app.get("/api/teacher/classes/", handleGetClasses);
app.get("/api/classes", handleGetClasses);
app.get("/api/classes/", handleGetClasses);
app.get("/api/admin/classes", handleGetClasses);
app.get("/api/admin/classes/", handleGetClasses);
app.post("/api/admin/classes", requireAuth, requireRole("superadmin"), (req, res) => {
  const { name, level } = req.body;
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Class name is required" });
  }
  const trimmedName = name.trim();
  const parsedLevel = Number(level);
  if (isNaN(parsedLevel) || parsedLevel < 1 || parsedLevel > 12) {
    return res.status(400).json({ error: "Valid standard/grade level between 1 and 12 is required" });
  }
  const duplicate = classes.find(
    (c) => !c.archived && c.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(409).json({ error: `A class named "${trimmedName}" already exists.` });
  }
  const newClass = {
    id: `cls-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: trimmedName,
    level: parsedLevel,
    archived: false
  };
  classes.push(newClass);
  res.status(201).json({ message: `Class "${trimmedName}" created successfully!`, class: newClass });
});
app.put("/api/admin/classes/:id", requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const { name, level, archived } = req.body;
  const c = classes.find((item) => item.id === id);
  if (!c) return res.status(404).json({ error: "Class not found" });
  if (name !== void 0) {
    const trimmed = name.trim();
    if (!trimmed) return res.status(400).json({ error: "Class name cannot be empty" });
    const duplicate = classes.find(
      (other) => other.id !== id && !other.archived && other.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) return res.status(409).json({ error: `A class named "${trimmed}" already exists.` });
    c.name = trimmed;
  }
  if (level !== void 0) {
    const parsedLevel = Number(level);
    if (!isNaN(parsedLevel) && parsedLevel >= 1 && parsedLevel <= 12) {
      c.level = parsedLevel;
    }
  }
  if (archived !== void 0) c.archived = Boolean(archived);
  res.json({ message: "Class updated successfully", class: c });
});
app.delete("/api/admin/classes/:id", requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const classIndex = classes.findIndex((c) => c.id === id);
  if (classIndex === -1) return res.status(404).json({ error: "Class not found" });
  const targetClass = classes[classIndex];
  const dependentStudents = users.filter((u) => u.role === "student" && u.classId === id);
  const dependentExams = exams.filter((e) => e.classId === id);
  const dependentSubmissions = submissions.filter((s) => s.classId === id);
  const dependentDivisions = divisions.filter((d) => d.classId === id);
  const hasHistoricalData = dependentStudents.length > 0 || dependentExams.length > 0 || dependentSubmissions.length > 0 || dependentDivisions.length > 0;
  if (hasHistoricalData) {
    targetClass.archived = true;
    return res.json({
      message: `Class "${targetClass.name}" safely archived. It contains ${dependentStudents.length} students, ${dependentExams.length} exams, ${dependentSubmissions.length} submissions, and ${dependentDivisions.length} divisions. Historical academic records remain preserved.`,
      archived: true,
      class: targetClass,
      dependencies: {
        students: dependentStudents.length,
        exams: dependentExams.length,
        submissions: dependentSubmissions.length,
        divisions: dependentDivisions.length
      }
    });
  }
  classes.splice(classIndex, 1);
  res.json({ message: `Class "${targetClass.name}" removed completely.`, deletedId: id });
});
app.post("/api/admin/divisions", requireAuth, requireRole("superadmin"), (req, res) => {
  const { classId, name, roomNumber } = req.body;
  if (!classId || typeof classId !== "string" || !classId.trim()) {
    return res.status(400).json({ error: "Target Class is required" });
  }
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Division name is required" });
  }
  const targetClass = classes.find((c) => c.id === classId.trim() && !c.archived);
  if (!targetClass) {
    return res.status(404).json({ error: "Target Class does not exist or has been archived" });
  }
  const trimmedName = name.trim();
  const duplicate = divisions.find(
    (d) => !d.archived && d.classId === targetClass.id && d.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(409).json({ error: `Division "${trimmedName}" already exists in ${targetClass.name}.` });
  }
  const newDiv = {
    id: `div-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    classId: targetClass.id,
    name: trimmedName,
    roomNumber: (roomNumber || "").trim(),
    archived: false
  };
  divisions.push(newDiv);
  res.status(201).json({ message: `Division "${trimmedName}" added to ${targetClass.name} successfully!`, division: newDiv });
});
app.put("/api/admin/divisions/:id", requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const { name, roomNumber, archived } = req.body;
  const div = divisions.find((d) => d.id === id);
  if (!div) return res.status(404).json({ error: "Division not found" });
  if (name !== void 0) {
    const trimmed = name.trim();
    if (!trimmed) return res.status(400).json({ error: "Division name cannot be empty" });
    const duplicate = divisions.find(
      (other) => other.id !== id && !other.archived && other.classId === div.classId && other.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) return res.status(409).json({ error: `Division "${trimmed}" already exists in this class.` });
    div.name = trimmed;
  }
  if (roomNumber !== void 0) div.roomNumber = roomNumber.trim();
  if (archived !== void 0) div.archived = Boolean(archived);
  res.json({ message: "Division updated successfully", division: div });
});
app.delete("/api/admin/divisions/:id", requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const divIndex = divisions.findIndex((d) => d.id === id);
  if (divIndex === -1) return res.status(404).json({ error: "Division not found" });
  const targetDiv = divisions[divIndex];
  const dependentStudents = users.filter((u) => u.role === "student" && u.divisionId === id);
  const dependentSubmissions = submissions.filter((s) => s.divisionId === id);
  const hasHistoricalData = dependentStudents.length > 0 || dependentSubmissions.length > 0;
  if (hasHistoricalData) {
    targetDiv.archived = true;
    return res.json({
      message: `Division "${targetDiv.name}" safely archived. It contains ${dependentStudents.length} students and ${dependentSubmissions.length} submissions. Historical records are preserved.`,
      archived: true,
      division: targetDiv
    });
  }
  divisions.splice(divIndex, 1);
  res.json({ message: `Division "${targetDiv.name}" removed completely.`, deletedId: id });
});
app.post("/api/admin/subjects", requireAuth, requireRole("superadmin"), (req, res) => {
  const { name, code, icon } = req.body;
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Subject name is required" });
  }
  if (!code || typeof code !== "string" || !code.trim()) {
    return res.status(400).json({ error: "Subject code is required" });
  }
  const trimmedName = name.trim();
  const trimmedCode = code.trim().toUpperCase();
  const existingCode = subjects.find((s) => s.code.toUpperCase() === trimmedCode);
  if (existingCode) {
    return res.status(409).json({ error: `Subject code "${trimmedCode}" is already assigned to "${existingCode.name}".` });
  }
  const existingName = subjects.find((s) => s.name.toLowerCase() === trimmedName.toLowerCase());
  if (existingName) {
    return res.status(409).json({ error: `A subject named "${trimmedName}" already exists with code ${existingName.code}.` });
  }
  const newSub = {
    id: `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: trimmedName,
    code: trimmedCode,
    icon: icon && typeof icon === "string" ? icon.trim() : "BookOpen"
  };
  subjects.push(newSub);
  res.status(201).json({ message: `Subject "${trimmedName}" (${trimmedCode}) created successfully!`, subject: newSub });
});
app.delete("/api/admin/subjects/:id", requireAuth, requireRole("superadmin"), (req, res) => {
  const { id } = req.params;
  const subIndex = subjects.findIndex((s) => s.id === id);
  if (subIndex === -1) return res.status(404).json({ error: "Subject not found" });
  const targetSub = subjects[subIndex];
  const dependentExams = exams.filter((e) => e.subjectId === id || e.subject && e.subject.toLowerCase() === targetSub.name.toLowerCase());
  const dependentQuestions = questionBank.filter((q) => q.subjectId === id || q.subject && q.subject.toLowerCase() === targetSub.name.toLowerCase());
  const dependentTeachers = users.filter((u) => u.role === "teacher" && Array.isArray(u.assignedSubjects) && u.assignedSubjects.some((a) => a.subjectId === id));
  if (dependentExams.length > 0 || dependentQuestions.length > 0 || dependentTeachers.length > 0) {
    return res.status(400).json({
      error: `Cannot delete Subject "${targetSub.name}": It has active dependencies (${dependentExams.length} exams, ${dependentQuestions.length} questions, ${dependentTeachers.length} teacher assignments).`
    });
  }
  subjects.splice(subIndex, 1);
  classSubjects = classSubjects.filter((cs) => cs.subjectId !== id);
  res.json({ message: `Subject "${targetSub.name}" removed successfully.`, deletedId: id });
});
app.post("/api/admin/teachers/assign", requireAuth, requireRole("superadmin"), (req, res) => {
  const { teacherId, assignments } = req.body;
  if (!teacherId) return res.status(400).json({ error: "Teacher ID is required" });
  const teacher = users.find((u) => u.id === teacherId && u.role === "teacher");
  if (!teacher) return res.status(404).json({ error: "Teacher not found or is not a faculty member" });
  if (!Array.isArray(assignments)) {
    return res.status(400).json({ error: "Assignments must be provided as an array" });
  }
  const validatedAssignments = [];
  const seenKeys = /* @__PURE__ */ new Set();
  for (const item of assignments) {
    if (!item.classId || !item.divisionId || !item.subjectId) {
      return res.status(400).json({ error: "Each assignment requires a valid class, division, and subject" });
    }
    const c = classes.find((cls) => cls.id === item.classId && !cls.archived);
    if (!c) {
      return res.status(400).json({ error: `Invalid class specified in assignment (ID: ${item.classId})` });
    }
    const d = divisions.find((div) => div.id === item.divisionId && div.classId === item.classId && !div.archived);
    if (!d) {
      return res.status(400).json({ error: `Division does not exist or does not belong to ${c.name}` });
    }
    const s = subjects.find((subj) => subj.id === item.subjectId);
    if (!s) {
      return res.status(400).json({ error: `Invalid subject specified in assignment (ID: ${item.subjectId})` });
    }
    const key = `${item.classId}|${item.divisionId}|${item.subjectId}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      validatedAssignments.push({
        classId: item.classId,
        divisionId: item.divisionId,
        subjectId: item.subjectId
      });
    }
  }
  teacher.assignedSubjects = validatedAssignments;
  res.json({
    message: `Teacher assignments updated for ${teacher.name} (${validatedAssignments.length} active allocation(s)).`,
    teacher: publicUser(teacher),
    assignmentsCount: validatedAssignments.length
  });
});
app.get("/api/admin/stats", requireAuth, requireRole("superadmin"), (req, res) => {
  const totalStudents = users.filter((u) => u.role === "student").length;
  const totalTeachers = users.filter((u) => u.role === "teacher").length;
  const totalParents = users.filter((u) => u.role === "parent").length;
  const totalClasses = classes.length;
  const totalExams = exams.length;
  const activeExams = exams.filter((e) => e.status === "published" && new Date(e.endTime) > /* @__PURE__ */ new Date()).length;
  const totalSubmissions = submissions.length;
  const avgPassRate = totalSubmissions > 0 ? Math.round(submissions.filter((s) => s.passed).length / totalSubmissions * 100) : 100;
  const flaggedCheatersCount = submissions.filter((s) => s.cheatingFlagged).length;
  res.json({
    totalStudents,
    totalTeachers,
    totalParents,
    totalClasses,
    totalExams,
    activeExams,
    totalSubmissions,
    avgPassRate,
    flaggedCheatersCount
  });
});
app.get("/api/teacher/exams", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  let list = exams;
  if (req.user.role === "teacher") {
    list = exams.filter((e) => e.teacherId === req.user.id);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ exams: items, pagination, total: pagination.total });
});
app.post(["/api/teacher/exams", "/api/exams"], requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const {
    title,
    description,
    subjectId: rawSubjectId,
    classId: rawClassId,
    targetClassId,
    divisionId: rawDivId,
    targetDivisionId,
    status,
    startTime,
    endTime,
    durationMinutes,
    passingScore,
    questions
  } = req.body;
  const classId = (rawClassId || targetClassId || (classes.length > 0 ? classes[0].id : "cls-10")).toString().trim();
  const subjectId = (req.body.subjectId || (subjects.length > 0 ? subjects[0].id : "sub-phy")).toString().trim();
  const examTitle = (title || "AI Generated Assessment").toString().trim();
  const divisionId = rawDivId || targetDivisionId || "all";
  if (!examTitle || !subjectId || !classId) {
    return res.status(400).json({ error: "Missing required exam details (title, subjectId, and classId are required)" });
  }
  if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, classId)) {
    return res.status(403).json({ error: "You are only authorized to create exams for classes assigned to your faculty profile." });
  }
  const subj = subjects.find((s) => s.id === subjectId);
  const cls = classes.find((c) => c.id === classId);
  const div = divisions.find((d) => d.id === divisionId);
  const questionList = questions || [];
  const totalMarks = questionList.reduce((sum, q) => sum + (Number(q.points || q.marks) || 10), 0);
  const newExam = {
    id: `exam-${Date.now()}`,
    title: examTitle,
    description: description || "",
    subjectId,
    subjectName: subj?.name || "General Subject",
    classId,
    targetClassId: classId,
    className: cls?.name || "Standard 10",
    divisionId,
    targetDivisionId: divisionId,
    divisionName: div?.name || (divisionId === "all" ? "All Divisions" : "Division A"),
    teacherId: req.user.id,
    teacherName: req.user.name,
    status: status || "draft",
    startTime: startTime || (/* @__PURE__ */ new Date()).toISOString(),
    endTime: endTime || new Date(Date.now() + 2 * 60 * 60 * 1e3).toISOString(),
    durationMinutes: Number(durationMinutes) || 30,
    passingScore: Number(passingScore) || 40,
    totalMarks: totalMarks || 10,
    questionCount: questionList.length,
    questions: questionList,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  exams.unshift(newExam);
  saveStateToDisk();
  res.status(201).json({ message: "Exam created successfully", exam: newExam });
});
app.put("/api/teacher/exams/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const index = exams.findIndex((e) => e.id === id);
  if (index === -1) return res.status(404).json({ error: "Exam not found" });
  const current = exams[index];
  if (req.user.role === "teacher" && current.teacherId !== req.user.id) {
    return res.status(403).json({ error: "You can only modify exams authored by you." });
  }
  const updatedQuestions = req.body.questions || current.questions;
  const totalMarks = updatedQuestions.reduce((sum, q) => sum + (Number(q.points) || 10), 0);
  const updatedExam = {
    ...current,
    ...req.body,
    questions: updatedQuestions,
    questionCount: updatedQuestions.length,
    totalMarks
  };
  exams[index] = updatedExam;
  saveStateToDisk();
  res.json({ message: "Exam updated successfully", exam: updatedExam });
});
app.delete("/api/teacher/exams/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  if (req.user.role === "teacher" && exam.teacherId !== req.user.id) {
    return res.status(403).json({ error: "You can only delete exams authored by you." });
  }
  if (exam.questions && Array.isArray(exam.questions)) {
    exam.questions.forEach((q) => {
      if (q.imageUrl) {
        deleteStorageFileIfLocal(q.imageUrl);
      }
    });
  }
  exams = exams.filter((e) => e.id !== id);
  saveStateToDisk();
  res.json({ message: "Exam and linked storage assets permanently deleted" });
});
app.post("/api/teacher/exams/:id/publish", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  if (req.user.role === "teacher" && exam.teacherId !== req.user.id) {
    return res.status(403).json({ error: "You can only publish exams authored by you." });
  }
  exam.status = "published";
  saveStateToDisk();
  res.json({ message: "Exam published to students", exam });
});
app.get("/api/teacher/question-bank", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { classId, chapterName, subjectId } = req.query;
  let list = questionBank;
  if (classId) {
    list = list.filter((q) => q.classId === classId);
  }
  if (chapterName) {
    list = list.filter((q) => q.chapterName === chapterName);
  }
  if (subjectId) {
    list = list.filter((q) => q.subjectId === subjectId);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ questions: items, pagination, total: pagination.total });
});
app.post("/api/teacher/question-bank", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { text, type, options, correctAnswer, explanation, points, imageUrl, subjectId, classId, chapterName } = req.body;
  if (!text || !options || correctAnswer === void 0) {
    return res.status(400).json({ error: "Question text, options, and correct answer configuration are required" });
  }
  const newQ = {
    id: `qb-${Date.now()}`,
    text,
    type: type || "single",
    options,
    correctAnswer,
    explanation: explanation || "",
    points: Number(points) || 10,
    imageUrl: imageUrl || "",
    subjectId: subjectId || "sub-phy",
    classId: classId || "cls-10",
    chapterName: chapterName || "General Chapter",
    inQuestionBank: true
  };
  questionBank.unshift(newQ);
  saveStateToDisk();
  res.status(201).json({ message: "Question saved to centralized bank", question: newQ });
});
app.post("/api/teacher/bulk-questions", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { questions, autoScheduleExam, examDetails } = req.body;
  if (!Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: "Questions array is required and must not be empty" });
  }
  const teacher = req.user;
  const addedQuestions = [];
  questions.forEach((q, idx) => {
    const newQ = {
      id: q.id || `qb-${Date.now()}-${idx}`,
      text: q.text || q.title || "",
      type: q.type || "single",
      options: Array.isArray(q.options) ? q.options : [],
      correctAnswer: q.correctAnswer,
      explanation: q.explanation || "",
      points: Number(q.points) || 1,
      imageUrl: q.imageUrl || "",
      subjectId: q.subjectId || examDetails?.subjectId || "sub-phy",
      classId: q.classId || examDetails?.classId || "cls-10",
      chapterName: q.chapterName || "Uploaded Chapter",
      inQuestionBank: true,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    questionBank.unshift(newQ);
    addedQuestions.push(newQ);
  });
  let createdExam = null;
  if (autoScheduleExam && examDetails) {
    const subj = subjects.find((s) => s.id === examDetails.subjectId) || subjects[0];
    const cls = classes.find((c) => c.id === examDetails.classId) || classes[0];
    const div = divisions.find((d) => d.id === examDetails.divisionId);
    const totalMarks = addedQuestions.reduce((acc, q) => acc + (Number(q.points) || 1), 0);
    const now2 = /* @__PURE__ */ new Date();
    const duration = Number(examDetails.durationMinutes) || 45;
    const startTime = examDetails.startTime ? new Date(examDetails.startTime).toISOString() : now2.toISOString();
    const endTime = examDetails.endTime ? new Date(examDetails.endTime).toISOString() : new Date(now2.getTime() + (duration + 120) * 6e4).toISOString();
    createdExam = {
      id: `exam-${Date.now()}`,
      title: examDetails.title || `Scheduled Examination (${subj?.name || "Subject"})`,
      description: examDetails.description || "Examination generated from uploaded curriculum question sheet.",
      subjectId: subj?.id || "sub-phy",
      subjectName: subj?.name || "General Science",
      classId: cls?.id || "cls-10",
      targetClassId: cls?.id || "cls-10",
      className: cls?.name || "Standard 10",
      divisionId: div?.id || "all",
      targetDivisionId: div?.id || "all",
      divisionName: div?.name || "All Divisions",
      teacherId: teacher.id,
      teacherName: teacher.name,
      status: examDetails.publishNow === false ? "draft" : "published",
      startTime,
      endTime,
      durationMinutes: duration,
      passingScore: Number(examDetails.passingScore) || 40,
      totalMarks,
      questionCount: addedQuestions.length,
      questions: addedQuestions,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    exams.unshift(createdExam);
  }
  saveStateToDisk();
  res.status(201).json({
    message: createdExam ? `Successfully imported ${addedQuestions.length} questions and scheduled exam "${createdExam.title}"` : `Successfully added ${addedQuestions.length} questions to Question Bank`,
    questionsImported: addedQuestions.length,
    exam: createdExam
  });
});
app.delete("/api/teacher/question-bank/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const question = questionBank.find((q) => q.id === id);
  if (!question) return res.status(404).json({ error: "Question not found in repository" });
  if (question.imageUrl) {
    deleteStorageFileIfLocal(question.imageUrl);
  }
  questionBank = questionBank.filter((q) => q.id !== id);
  res.json({ message: "Question and linked diagram file deleted successfully", deletedId: id });
});
app.get("/api/teacher/submissions", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { examId } = req.query;
  let list = submissions;
  if (examId) {
    list = submissions.filter((s) => s.examId === examId);
  }
  if (req.user.role === "teacher") {
    const assignedClassIds = getTeacherAssignedClassIds(req.user);
    list = list.filter((s) => assignedClassIds.has(s.classId) || exams.some((e) => e.id === s.examId && e.teacherId === req.user.id));
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ submissions: items, pagination, total: pagination.total });
});
app.delete("/api/teacher/submissions/:submissionId", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { submissionId } = req.params;
  const index = submissions.findIndex((s) => s.id === submissionId);
  if (index === -1) {
    return res.status(404).json({ error: "Submission record not found" });
  }
  const removed = submissions.splice(index, 1)[0];
  res.json({ message: "Submission record permanently purged", submission: removed });
});
app.post("/api/teacher/reschedule", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { submissionId, studentId, examId } = req.body;
  const index = submissions.findIndex(
    (s) => s.id === submissionId || s.studentId === studentId && s.examId === examId
  );
  if (index === -1) {
    submissions = submissions.filter((s) => !(s.studentId === studentId && s.examId === examId));
    return res.json({ message: "Exam successfully rescheduled! Student can now retake the test." });
  }
  submissions.splice(index, 1);
  res.json({ message: "Exam successfully rescheduled! Student can now retake the test." });
});
app.get("/api/teacher/academic-rules", requireAuth, (req, res) => {
  res.json({ config: academicConfig });
});
app.put("/api/teacher/academic-rules", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { testBadges, overallBadges, standingTiers } = req.body;
  if (testBadges) academicConfig.testBadges = testBadges;
  if (overallBadges) academicConfig.overallBadges = overallBadges;
  if (standingTiers) academicConfig.standingTiers = standingTiers;
  res.json({ message: "Academic threshold and standing criteria updated", config: academicConfig });
});
app.get("/api/teacher/student-standings", requireAuth, (req, res) => {
  const students = users.filter((u) => u.role === "student");
  const leaderboard = students.map((stud) => {
    const studSubmissions = submissions.filter((s) => s.studentId === stud.id);
    const totalExams = studSubmissions.length;
    const avgScore = totalExams > 0 ? Math.round(studSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : stud.bonusPoints ? Math.min(100, Math.round(stud.bonusPoints / 3)) : 0;
    const cls = classes.find((c) => c.id === stud.classId);
    const div = divisions.find((d) => d.id === stud.divisionId);
    let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
    for (const tier of academicConfig.standingTiers) {
      if (avgScore >= tier.minAveragePercentage) {
        assignedTier = tier;
        break;
      }
    }
    const earnedTestBadges = [];
    studSubmissions.forEach((subm) => {
      academicConfig.testBadges.forEach((rule) => {
        if (subm.percentage >= rule.minPercentage) {
          earnedTestBadges.push({
            ruleId: rule.id,
            name: rule.name,
            examTitle: subm.examTitle,
            percentage: subm.percentage,
            iconName: rule.iconName
          });
        }
      });
    });
    const earnedOverallBadges = [];
    academicConfig.overallBadges.forEach((rule) => {
      if (rule.criteriaType === "bonusPoints" && (stud.bonusPoints || 0) >= rule.thresholdValue) {
        earnedOverallBadges.push(rule);
      } else if (rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue) {
        earnedOverallBadges.push(rule);
      }
    });
    return {
      studentId: stud.id,
      name: stud.name,
      rollNo: stud.rollNo || "NRES-ST-001",
      avatarUrl: stud.avatarUrl,
      classId: stud.classId,
      className: cls?.name || "Standard 10",
      divisionName: div?.name || "Division A",
      bonusPoints: stud.bonusPoints || 0,
      totalExamsTaken: totalExams,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
      earnedTestBadges,
      earnedOverallBadges,
      parentId: stud.parentId
    };
  });
  leaderboard.sort((a, b) => b.averagePercentage - a.averagePercentage || b.bonusPoints - a.bonusPoints);
  const topRankRule = academicConfig.overallBadges.find((r) => r.criteriaType === "topRank");
  if (topRankRule) {
    leaderboard.slice(0, 3).forEach((item) => {
      if (!item.earnedOverallBadges.some((b) => b.id === topRankRule.id)) {
        item.earnedOverallBadges.push(topRankRule);
      }
    });
  }
  const { limit, offset } = parsePagination(req, 100, 100);
  const total = leaderboard.length;
  const paginatedLeaderboard = leaderboard.slice(offset, offset + limit);
  res.json({
    leaderboard: paginatedLeaderboard,
    config: academicConfig,
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total
    }
  });
});
app.get("/api/materials", requireAuth, (req, res) => {
  const { classId, divisionId } = req.query;
  let list = studyMaterials;
  if (classId) {
    list = list.filter((m) => m.classId === classId);
  }
  if (divisionId) {
    list = list.filter((m) => m.divisionId === divisionId);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ materials: items, pagination, total: pagination.total });
});
app.post("/api/teacher/materials", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { title, description, subjectId, classId, divisionId, type, url, fileName, fileSize } = req.body;
  if (!title || !subjectId || !classId || !divisionId || !url) {
    return res.status(400).json({ error: "Missing required study material fields" });
  }
  const subj = subjects.find((s) => s.id === subjectId);
  const cls = classes.find((c) => c.id === classId);
  const div = divisions.find((d) => d.id === divisionId);
  const newMat = {
    id: `mat-${Date.now()}`,
    title,
    description: description || "",
    subjectId,
    subjectName: subj?.name || "Subject Material",
    classId,
    className: cls?.name || "Standard 10",
    divisionId,
    divisionName: div?.name || "Division A",
    teacherId: req.user.id,
    teacherName: req.user.name,
    type: type || "file",
    url,
    fileName: fileName || (type === "file" ? `${title.replace(/\s+/g, "_")}.pdf` : void 0),
    fileSize: fileSize || (type === "file" ? "2.1 MB" : void 0),
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  studyMaterials.unshift(newMat);
  saveStateToDisk();
  res.status(201).json({ message: "Study material uploaded", material: newMat });
});
app.delete("/api/teacher/materials/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const material = studyMaterials.find((m) => m.id === id);
  if (!material) {
    return res.status(404).json({ error: "Study material not found" });
  }
  if (req.user.role === "teacher" && material.teacherId !== req.user.id) {
    return res.status(403).json({ error: "Unauthorized: you can only delete your own study materials" });
  }
  studyMaterials = studyMaterials.filter((m) => m.id !== id);
  saveStateToDisk();
  res.json({ message: "Material removed" });
});
app.get("/api/student/exams", requireAuth, requireRole("student"), (req, res) => {
  const student = req.user;
  const eligibleExams = exams.filter(
    (e) => (e.classId === student.classId || e.targetClassId === student.classId) && (e.divisionId === student.divisionId || e.targetDivisionId === student.divisionId || e.divisionId === "all" || e.targetDivisionId === "all" || !e.divisionId) && e.status === "published"
  );
  const studentSubmissions = submissions.filter((s) => s.studentId === student.id);
  const enrichedExams = eligibleExams.map((e) => {
    const submission = studentSubmissions.find((s) => s.examId === e.id);
    const hasSubmitted = !!submission;
    const isWindowClosed = /* @__PURE__ */ new Date() > new Date(e.endTime);
    const isWindowOpen = /* @__PURE__ */ new Date() >= new Date(e.startTime) && !isWindowClosed;
    return {
      ...e,
      questions: void 0,
      // Do not expose questions in listing
      hasSubmitted,
      submissionSummary: submission ? {
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        bonusPointsAwarded: submission.bonusPointsAwarded,
        cheatingFlagged: submission.cheatingFlagged,
        submittedAt: submission.submittedAt
      } : null,
      isWindowClosed,
      isWindowOpen,
      canReview: hasSubmitted && isWindowClosed
      // LOCKED until entire window closes!
    };
  });
  const linkedParentUser = users.find(
    (u) => u.role === "parent" && (u.id === student.parentId || u.childrenIds && u.childrenIds.includes(student.id))
  );
  const linkedParent = linkedParentUser ? {
    id: linkedParentUser.id,
    name: linkedParentUser.name,
    email: linkedParentUser.email,
    phone: linkedParentUser.phone || null,
    relationship: "Primary Guardian",
    username: linkedParentUser.username
  } : null;
  const totalExams = studentSubmissions.length;
  const avgScore = totalExams > 0 ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85;
  let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
  for (const tier of academicConfig.standingTiers) {
    if (avgScore >= tier.minAveragePercentage) {
      assignedTier = tier;
      break;
    }
  }
  const earnedTestBadges = [];
  studentSubmissions.forEach((subm) => {
    academicConfig.testBadges.forEach((rule) => {
      if (subm.percentage >= rule.minPercentage) {
        earnedTestBadges.push({
          ruleId: rule.id,
          name: rule.name,
          examTitle: subm.examTitle,
          percentage: subm.percentage,
          iconName: rule.iconName
        });
      }
    });
  });
  const earnedOverallBadges = [];
  academicConfig.overallBadges.forEach((rule) => {
    if (rule.criteriaType === "bonusPoints" && (student.bonusPoints || 0) >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    } else if (rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    }
  });
  const { items: paginatedExams, pagination } = paginateArray(enrichedExams, req);
  res.json({
    exams: paginatedExams,
    pagination,
    total: pagination.total,
    student: {
      ...publicUser(student),
      linkedParent,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
      earnedTestBadges,
      earnedOverallBadges
    },
    linkedParent,
    academicStanding: assignedTier,
    badges: {
      testBadges: earnedTestBadges,
      overallBadges: earnedOverallBadges
    }
  });
});
app.get("/api/student/profile", requireAuth, requireRole("student"), (req, res) => {
  const student = req.user;
  const linkedParentUser = users.find(
    (u) => u.role === "parent" && (u.id === student.parentId || u.childrenIds && u.childrenIds.includes(student.id))
  );
  const studentSubmissions = submissions.filter((s) => s.studentId === student.id);
  const totalExams = studentSubmissions.length;
  const avgScore = totalExams > 0 ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85;
  let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
  for (const tier of academicConfig.standingTiers) {
    if (avgScore >= tier.minAveragePercentage) {
      assignedTier = tier;
      break;
    }
  }
  const earnedTestBadges = [];
  studentSubmissions.forEach((subm) => {
    academicConfig.testBadges.forEach((rule) => {
      if (subm.percentage >= rule.minPercentage) {
        earnedTestBadges.push({
          ruleId: rule.id,
          name: rule.name,
          examTitle: subm.examTitle,
          percentage: subm.percentage,
          iconName: rule.iconName
        });
      }
    });
  });
  const earnedOverallBadges = [];
  academicConfig.overallBadges.forEach((rule) => {
    if (rule.criteriaType === "bonusPoints" && (student.bonusPoints || 0) >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    } else if (rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    }
  });
  res.json({
    student: {
      ...publicUser(student),
      averagePercentage: avgScore,
      academicStanding: assignedTier
    },
    linkedParent: linkedParentUser ? {
      id: linkedParentUser.id,
      name: linkedParentUser.name,
      email: linkedParentUser.email,
      phone: linkedParentUser.phone || null,
      relationship: "Primary Guardian",
      username: linkedParentUser.username
    } : null,
    academicStanding: assignedTier,
    badges: {
      testBadges: earnedTestBadges,
      overallBadges: earnedOverallBadges
    }
  });
});
app.get("/api/exams/:id/take", requireAuth, requireRole("student"), (req, res) => {
  const { id } = req.params;
  const student = req.user;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  const check = canStudentTakeExam(student, exam);
  if (!check.allowed) {
    return res.status(check.status).json({ error: check.error });
  }
  let attempt = examAttempts.find((a) => a.examId === exam.id && a.studentId === student.id);
  const now2 = /* @__PURE__ */ new Date();
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${student.id.slice(-4)}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: now2.toISOString(),
      savedAnswers: {},
      status: "in_progress"
    };
    examAttempts.push(attempt);
    saveStateToDisk();
  }
  const totalDurationSec = (exam.durationMinutes || 30) * 60;
  const startedAtMs = new Date(attempt.startedAt).getTime();
  const elapsedSec = Math.max(0, Math.floor((now2.getTime() - startedAtMs) / 1e3));
  let remainingSeconds = Math.max(0, totalDurationSec - elapsedSec);
  if (exam.endTime) {
    const endMs = new Date(exam.endTime).getTime();
    const untilEndSec = Math.max(0, Math.floor((endMs - now2.getTime()) / 1e3));
    remainingSeconds = Math.min(remainingSeconds, untilEndSec);
  }
  const sanitizedQuestions = (exam.questions || []).map((q) => ({
    id: q.id,
    text: q.text,
    type: q.type,
    options: q.options,
    points: q.points,
    imageUrl: q.imageUrl
  }));
  res.json({
    exam: {
      id: exam.id,
      title: exam.title,
      description: exam.description,
      subjectName: exam.subjectName,
      className: exam.className,
      divisionName: exam.divisionName,
      teacherName: exam.teacherName,
      durationMinutes: exam.durationMinutes,
      totalMarks: exam.totalMarks,
      passingScore: exam.passingScore,
      endTime: exam.endTime,
      questions: sanitizedQuestions
    },
    questions: sanitizedQuestions,
    attempt: {
      id: attempt.id,
      startedAt: attempt.startedAt,
      savedAnswers: attempt.savedAnswers || {},
      remainingSeconds,
      status: attempt.status
    }
  });
});
app.put("/api/exams/:id/attempt/answers", requireAuth, requireRole("student"), (req, res) => {
  const { id } = req.params;
  const { answers } = req.body;
  const student = req.user;
  const alreadySubmitted = submissions.some((s) => s.examId === id && s.studentId === student.id && !s.rescheduled);
  if (alreadySubmitted) {
    return res.status(409).json({ error: "Exam has already been submitted." });
  }
  let attempt = examAttempts.find((a) => a.examId === id && a.studentId === student.id);
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${student.id.slice(-4)}`,
      examId: id,
      studentId: student.id,
      startedAt: (/* @__PURE__ */ new Date()).toISOString(),
      savedAnswers: {},
      status: "in_progress"
    };
    examAttempts.push(attempt);
  }
  if (attempt.status === "completed") {
    return res.status(400).json({ error: "Exam attempt is already closed." });
  }
  attempt.savedAnswers = { ...attempt.savedAnswers || {}, ...answers || {} };
  attempt.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  saveStateToDisk();
  res.json({
    success: true,
    savedAt: attempt.updatedAt,
    answerCount: Object.keys(attempt.savedAnswers).length
  });
});
app.post("/api/exams/:id/submit", requireAuth, requireRole("student"), (req, res) => {
  const { id } = req.params;
  const { answers, cheatingLog } = req.body;
  const student = req.user;
  const idempotencyKey = req.headers["idempotency-key"] || req.body?.idempotencyKey;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  if (idempotencyKey) {
    const existing = submissions.find((s) => s.idempotencyKey === idempotencyKey);
    if (existing) {
      return res.status(200).json({
        message: "Submission replayed idempotently",
        score: existing.score,
        totalMarks: existing.totalMarks,
        percentage: existing.percentage,
        passed: existing.passed,
        submission: existing,
        result: {
          score: existing.score,
          totalMarks: existing.totalMarks,
          percentage: existing.percentage,
          passed: existing.passed,
          bonusPointsAwarded: existing.bonusPointsAwarded,
          cheatingFlagged: existing.cheatingFlagged
        },
        idempotentReplay: true
      });
    }
  }
  if (exam.status !== "published") {
    return res.status(400).json({ error: "Cannot submit a non-published or draft examination." });
  }
  const now2 = /* @__PURE__ */ new Date();
  if (exam.startTime && now2 < new Date(exam.startTime)) {
    return res.status(400).json({ error: "Examination window has not opened yet." });
  }
  if (exam.endTime && now2.getTime() > new Date(exam.endTime).getTime() + 5 * 60 * 1e3) {
    return res.status(400).json({ error: "Examination window has expired." });
  }
  const matchesClass = !exam.classId || exam.classId === student.classId || exam.targetClassId === student.classId;
  const matchesDiv = !exam.divisionId || exam.divisionId === "all" || exam.targetDivisionId === "all" || exam.divisionId === student.divisionId || exam.targetDivisionId === student.divisionId;
  if (!matchesClass || !matchesDiv) {
    return res.status(403).json({ error: "This examination is not assigned to your class and division." });
  }
  const alreadySubmitted = submissions.find((s) => s.examId === exam.id && s.studentId === student.id && !s.rescheduled);
  if (alreadySubmitted) {
    if (idempotencyKey) {
      return res.status(200).json({
        message: "Submission replayed idempotently",
        score: alreadySubmitted.score,
        totalMarks: alreadySubmitted.totalMarks,
        percentage: alreadySubmitted.percentage,
        passed: alreadySubmitted.passed,
        submission: alreadySubmitted,
        result: {
          score: alreadySubmitted.score,
          totalMarks: alreadySubmitted.totalMarks,
          percentage: alreadySubmitted.percentage,
          passed: alreadySubmitted.passed,
          bonusPointsAwarded: alreadySubmitted.bonusPointsAwarded,
          cheatingFlagged: alreadySubmitted.cheatingFlagged
        },
        idempotentReplay: true
      });
    }
    return res.status(409).json({ error: "You have already submitted this exam. Duplicate submissions are not permitted." });
  }
  let score = 0;
  const questions = exam.questions || [];
  const computedTotal = questions.reduce((sum, q) => sum + (Number(q.points) || 0), 0);
  const totalMarks = computedTotal > 0 ? computedTotal : Number(exam.totalMarks) || 10;
  questions.forEach((q) => {
    const studentAns = answers ? answers[q.id] : void 0;
    const pts = Number(q.points) || 1;
    if (studentAns !== void 0 && studentAns !== null && studentAns !== "") {
      if (q.type === "single" || q.type === "true_false" || q.type === "mcq") {
        if (String(studentAns).trim().toLowerCase() === String(q.correctAnswer ?? "").trim().toLowerCase()) {
          score += pts;
        }
      } else if (q.type === "multi" || q.type === "multiple") {
        const correctList = (Array.isArray(q.correctAnswer) ? q.correctAnswer : [q.correctAnswer]).map(String).sort();
        const studentList = (Array.isArray(studentAns) ? studentAns : [studentAns]).map(String).sort();
        const isExactMatch = correctList.length === studentList.length && correctList.every((val, i) => val === studentList[i]);
        if (isExactMatch) {
          score += pts;
        }
      } else if (q.type === "short" || q.type === "text") {
        if (q.correctAnswer != null && String(studentAns).trim().toLowerCase() === String(q.correctAnswer).trim().toLowerCase()) {
          score += pts;
        }
      }
    }
  });
  const percentage = totalMarks > 0 ? Math.round(score / totalMarks * 100) : 0;
  const passed = percentage >= (exam.passingScore || 40);
  const bonusAwarded = percentage;
  student.bonusPoints = (student.bonusPoints || 0) + bonusAwarded;
  const violationCount = Number(cheatingLog?.violationCount) || 0;
  const cheatingFlagged = violationCount >= 3 || cheatingLog?.cheatingFlagged === true;
  if (violationCount > 0) {
    cheatingAudits.unshift({
      id: `cht-${Date.now()}`,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      studentId: student.id,
      studentName: student.name,
      studentRollNo: student.rollNo || "NRES-ST-001",
      examId: exam.id,
      examTitle: exam.title,
      violationCount,
      actionTaken: cheatingFlagged ? "Flagged & Force-Submitted" : violationCount === 2 ? "Warning 2" : "Warning 1",
      details: cheatingFlagged ? `Exceeded 2 window blur warnings. Force-submitted with malpractice cheating flag.` : `${violationCount} window focus losses recorded during exam session.`
    });
    if (cheatingAudits.length > 500) cheatingAudits.pop();
  }
  const newSubmission = {
    id: `subm-${Date.now()}`,
    examId: exam.id,
    examTitle: exam.title,
    subjectName: exam.subjectName,
    studentId: student.id,
    studentName: student.name,
    studentRollNo: student.rollNo || "NRES-ST-001",
    classId: exam.classId,
    divisionId: exam.divisionId,
    answers: answers || {},
    score,
    totalMarks,
    percentage,
    passed,
    bonusPointsAwarded: bonusAwarded,
    submittedAt: (/* @__PURE__ */ new Date()).toISOString(),
    cheatingFlagged,
    cheatingDetails: {
      violationCount,
      blurTimestamps: cheatingLog?.blurTimestamps || [],
      reason: cheatingFlagged ? `Exceeded 2 window blur warnings (Total ${violationCount} focus losses detected). Exam force-submitted.` : violationCount > 0 ? `${violationCount} minor focus loss warnings logged.` : "Clean session with no tab switches."
    },
    rescheduled: false,
    idempotencyKey: idempotencyKey || null
  };
  submissions.unshift(newSubmission);
  const attempt = examAttempts.find((a) => a.examId === exam.id && a.studentId === student.id);
  if (attempt) {
    attempt.status = "completed";
    attempt.completedAt = (/* @__PURE__ */ new Date()).toISOString();
  }
  saveStateToDisk();
  res.status(201).json({
    message: "Examination submitted and auto-graded successfully",
    score,
    totalMarks,
    percentage,
    passed,
    submission: newSubmission,
    result: {
      score,
      totalMarks,
      percentage,
      passed,
      bonusPointsAwarded: bonusAwarded,
      newTotalBonusPoints: student.bonusPoints,
      cheatingFlagged,
      isWindowClosed: /* @__PURE__ */ new Date() > new Date(exam.endTime)
    }
  });
});
app.get("/api/exams/:id/review", requireAuth, (req, res) => {
  const { id } = req.params;
  const caller = req.user;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  let submission = null;
  if (caller.role === "student") {
    submission = submissions.find((s) => s.examId === id && s.studentId === caller.id);
  } else if (caller.role === "parent") {
    const studentIdQuery = req.query.studentId || "";
    submission = submissions.find(
      (s) => s.examId === id && (caller.childrenIds || []).includes(s.studentId) && (!studentIdQuery || s.studentId === studentIdQuery)
    );
  } else if (caller.role === "teacher" || caller.role === "superadmin") {
    const studentIdQuery = req.query.studentId || "";
    submission = studentIdQuery ? submissions.find((s) => s.examId === id && s.studentId === studentIdQuery) : submissions.find((s) => s.examId === id);
  }
  if (!submission) {
    return res.status(404).json({ error: "No submission found for this exam." });
  }
  const nowTime = /* @__PURE__ */ new Date();
  const hasEndTime = Boolean(exam.endTime);
  const endTime = hasEndTime ? new Date(exam.endTime) : null;
  const isWindowClosed = !hasEndTime || !endTime || isNaN(endTime.getTime()) || nowTime >= endTime;
  const isStaff = caller.role === "teacher" || caller.role === "superadmin";
  const isForced = isStaff && (req.query.force === "true" || req.query.force === "1");
  if (!isWindowClosed && !isStaff && !isForced) {
    return res.json({
      locked: true,
      message: "Detailed answer key and review are locked to prevent early answer sharing until the entire exam window concludes for all students.",
      windowClosesAt: exam.endTime,
      submission: {
        id: submission.id,
        examId: submission.examId,
        studentId: submission.studentId,
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        submittedAt: submission.submittedAt
      },
      summary: {
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        bonusPointsAwarded: submission.bonusPointsAwarded
      }
    });
  }
  const questionsWithAnswers = (exam.questions || []).map((q) => ({
    id: q.id,
    text: q.text,
    type: q.type,
    options: q.options,
    points: q.points,
    imageUrl: q.imageUrl,
    correctAnswer: q.correctAnswer,
    explanation: q.explanation,
    studentAnswer: submission.answers ? submission.answers[q.id] : void 0
  }));
  res.json({
    locked: false,
    examTitle: exam.title,
    subjectName: exam.subjectName,
    submission,
    questions: questionsWithAnswers
  });
});
app.get("/api/parent/children", requireAuth, requireRole("parent", "superadmin"), (req, res) => {
  const targetParent = req.user.role === "superadmin" && req.query.parentId ? users.find((u) => u.id === req.query.parentId && u.role === "parent") || req.user : req.user;
  if (!targetParent) return res.status(404).json({ error: "Parent not found" });
  const children = users.filter((u) => (targetParent.childrenIds || []).includes(u.id));
  const childrenWithClasses = children.map((ch) => {
    const cls = classes.find((c) => c.id === ch.classId);
    const div = divisions.find((d) => d.id === ch.divisionId);
    return {
      ...publicUser(ch),
      className: cls?.name || "Standard 10",
      divisionName: div?.name || "Division A"
    };
  });
  res.json({ parent: publicUser(targetParent), children: childrenWithClasses });
});
app.get("/api/parent/child/:studentId/results", requireAuth, (req, res) => {
  const { studentId } = req.params;
  const student = users.find((u) => u.id === studentId);
  if (!student) return res.status(404).json({ error: "Child not found" });
  if (!canParentAccessStudent(req.user, student)) {
    return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
  }
  const childSubmissions = submissions.filter((s) => s.studentId === studentId);
  const childClass = classes.find((c) => c.id === student.classId);
  const childDiv = divisions.find((d) => d.id === student.divisionId);
  res.json({
    student: {
      ...publicUser(student),
      className: childClass?.name || "Standard 10",
      divisionName: childDiv?.name || "Division A"
    },
    submissions: childSubmissions,
    results: childSubmissions
  });
});
app.get("/api/parent/children/:studentId/details", requireAuth, (req, res) => {
  const { studentId } = req.params;
  const student = users.find((u) => u.id === studentId);
  if (!student) return res.status(404).json({ error: "Child not found" });
  if (!canParentAccessStudent(req.user, student)) {
    return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
  }
  const childSubmissions = submissions.filter((s) => s.studentId === studentId);
  const childClass = classes.find((c) => c.id === student.classId);
  const childDiv = divisions.find((d) => d.id === student.divisionId);
  res.json({
    student: {
      ...publicUser(student),
      className: childClass?.name || "Standard 10",
      divisionName: childDiv?.name || "Division A"
    },
    submissions: childSubmissions
  });
});
app.get("/api/notices", requireAuth, (req, res) => {
  const { audience, limit } = req.query;
  let filtered = [...schoolNotices];
  if (audience && typeof audience === "string") {
    const target = audience.toLowerCase();
    filtered = filtered.filter((n) => {
      const a = (n.targetAudience || "All").toLowerCase();
      return a === "all" || a === target || a.includes(target);
    });
  }
  const { items, pagination } = paginateArray(filtered, req);
  res.json({ notices: items, pagination, total: pagination.total });
});
app.post("/api/notices", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { title, content, category, targetAudience, isPinned, priority } = req.body;
  const author = req.user;
  if (!title || !content) {
    return res.status(400).json({ error: "Title and content are required for notice publication" });
  }
  const newNotice = {
    id: `ntc-${Date.now()}`,
    title: title.trim(),
    content: content.trim(),
    category: category || "General Announcement",
    targetAudience: targetAudience || "All",
    isPinned: Boolean(isPinned),
    priority: priority || "normal",
    authorName: author.name,
    authorRole: author.role,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  schoolNotices.unshift(newNotice);
  if (schoolNotices.length > 50) {
    schoolNotices = schoolNotices.slice(0, 50);
  }
  saveStateToDisk();
  res.status(201).json({ message: "Notice published and broadcasted successfully", notice: newNotice });
});
app.delete("/api/notices/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  schoolNotices = schoolNotices.filter((n) => n.id !== id);
  saveStateToDisk();
  res.json({ message: "Notice removed" });
});
app.get("/api/parent/recipients", requireAuth, requireRole("parent", "superadmin"), (req, res) => {
  const { studentId } = req.query;
  const student = users.find((u) => u.id === studentId);
  if (!student) {
    return res.json({ recipients: [] });
  }
  const teachers = users.filter((u) => u.role === "teacher");
  const assignedTeachers = [];
  const addedKeys = /* @__PURE__ */ new Set();
  teachers.forEach((t) => {
    if (t.assignedSubjects && Array.isArray(t.assignedSubjects)) {
      t.assignedSubjects.forEach((asg) => {
        const matchesClass = asg.classId === student.classId;
        const matchesDivision = !asg.divisionId || asg.divisionId === student.divisionId;
        if (matchesClass && matchesDivision) {
          const subj = subjects.find((s) => s.id === asg.subjectId);
          const key = `${t.id}-${asg.subjectId}`;
          if (!addedKeys.has(key)) {
            addedKeys.add(key);
            assignedTeachers.push({
              id: t.id,
              name: t.name,
              role: "teacher",
              email: t.email,
              subjectName: subj?.name || "Assigned Subject",
              subjectCode: subj?.code || "",
              label: `${t.name} (${subj?.name || "Subject Faculty"})`,
              subject: subj?.name || "Subject Teacher"
            });
          }
        }
      });
    }
  });
  if (assignedTeachers.length === 0) {
    teachers.forEach((t) => {
      const teachesClass = t.assignedSubjects?.some((asg) => asg.classId === student.classId);
      if (teachesClass) {
        assignedTeachers.push({
          id: t.id,
          name: t.name,
          role: "teacher",
          email: t.email,
          subjectName: "Class Faculty",
          subjectCode: "",
          label: `${t.name} (Class Faculty)`,
          subject: "Teacher"
        });
      }
    });
  }
  res.json({
    recipients: assignedTeachers
  });
});
app.get("/api/teacher/roster", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const teacherId = req.user.role === "teacher" ? req.user.id : req.query.teacherId || req.user.id;
  const teacher = users.find((u) => u.id === teacherId && (u.role === "teacher" || u.role === "superadmin")) || (req.user.role === "teacher" || req.user.role === "superadmin" ? req.user : null);
  if (!teacher) {
    return res.status(404).json({ error: "Teacher profile not found" });
  }
  const assignedClassIds = /* @__PURE__ */ new Set();
  const assignedDivIds = /* @__PURE__ */ new Set();
  (teacher.assignedSubjects || []).forEach((asg) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
    if (asg.divisionId) assignedDivIds.add(asg.divisionId);
  });
  const filterByClass = assignedClassIds.size > 0;
  const rosterStudents = users.filter((u) => {
    if (u.role !== "student") return false;
    if (!filterByClass) return true;
    return assignedClassIds.has(u.classId);
  });
  const studentIds = new Set(rosterStudents.map((s) => s.id));
  const rosterParents = users.filter((u) => {
    if (u.role !== "parent") return false;
    return (u.childrenIds || []).some((cid) => studentIds.has(cid));
  });
  const enrichedStudents = rosterStudents.map((s) => {
    const parent = users.find((u) => u.id === s.parentId && u.role === "parent");
    const cls = classes.find((c) => c.id === s.classId);
    const div = divisions.find((d) => d.id === s.divisionId);
    return {
      ...publicUser(s),
      className: cls?.name || "Assigned Class",
      divisionName: div?.name || "",
      parentName: parent?.name || null,
      parentPhone: parent?.phone || null,
      parentEmail: parent?.email || null
    };
  });
  const enrichedParents = rosterParents.map((p) => {
    const linkedStudents = (p.childrenIds || []).map((cid) => {
      const stud = users.find((u) => u.id === cid && u.role === "student");
      if (!stud) return null;
      const cls = classes.find((c) => c.id === stud.classId);
      const div = divisions.find((d) => d.id === stud.divisionId);
      return {
        id: stud.id,
        name: stud.name,
        rollNo: stud.rollNo,
        classId: stud.classId,
        className: cls?.name || "",
        divisionName: div?.name || "",
        isAssignedToTeacher: filterByClass ? assignedClassIds.has(stud.classId) : true
      };
    }).filter(Boolean);
    return {
      ...publicUser(p),
      linkedStudents
    };
  });
  const teacherClassesList = classes.filter((c) => !filterByClass || assignedClassIds.has(c.id));
  const teacherDivisionsList = divisions.filter((d) => !filterByClass || assignedClassIds.has(d.classId));
  const { limit, offset } = parsePagination(req, 100, 100);
  const totalStudents = enrichedStudents.length;
  const paginatedStudents = enrichedStudents.slice(offset, offset + limit);
  const totalParents = enrichedParents.length;
  const paginatedParents = enrichedParents.slice(offset, offset + limit);
  res.json({
    teacher: {
      id: teacher.id,
      name: teacher.name,
      employeeId: teacher.employeeId,
      assignedClassIds: Array.from(assignedClassIds)
    },
    students: paginatedStudents,
    parents: paginatedParents,
    classes: teacherClassesList,
    divisions: teacherDivisionsList,
    pagination: {
      totalStudents,
      totalParents,
      limit,
      offset,
      hasMore: offset + limit < Math.max(totalStudents, totalParents)
    }
  });
});
app.post("/api/teacher/students", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const {
    name,
    phone,
    email,
    rollNo,
    classId,
    divisionId,
    username,
    password,
    existingParentId,
    parentName,
    parentPhone,
    parentEmail
  } = req.body;
  const teacher = req.user.role === "teacher" ? req.user : users.find((u) => u.role === "teacher");
  if (!name || !phone || !classId) {
    return res.status(400).json({ error: "Student Full Name, Mobile Number, and Class are required" });
  }
  if (!divisionId) {
    return res.status(400).json({ error: "Division is required when registering a student" });
  }
  const assignedClassIds = /* @__PURE__ */ new Set();
  (teacher?.assignedSubjects || []).forEach((asg) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
  });
  if (assignedClassIds.size > 0 && !assignedClassIds.has(classId)) {
    return res.status(403).json({ error: "You are only authorized to register students into classes assigned to your faculty profile." });
  }
  if (password !== void 0 && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters long." });
  }
  const studentId = `usr-stud-${Date.now().toString().slice(-5)}`;
  const studBase = `student.${name.toLowerCase().replace(/[^a-z0-9]/g, "") || "user"}`;
  let studUsername = (username || studBase).trim();
  if (!username) {
    let attempts = 0;
    while (users.some((x) => x.username && x.username.toLowerCase() === studUsername.toLowerCase()) && attempts < 15) {
      studUsername = `${studBase}${Math.floor(100 + Math.random() * 900)}`;
      attempts++;
    }
  } else if (users.some((x) => x.username && x.username.toLowerCase() === studUsername.toLowerCase())) {
    return res.status(409).json({ error: `Username "${studUsername}" is already taken.` });
  }
  const studPassword = (password || "").trim() || generateSecureTemporaryPassword();
  const studEmail = (email || `${studUsername}@student.nexusrana.edu`).trim();
  let parentId = void 0;
  let newParentUser = null;
  let newParentPassword = void 0;
  if (existingParentId) {
    const existingParent = users.find((u) => u.id === existingParentId && u.role === "parent");
    if (existingParent) {
      parentId = existingParent.id;
      existingParent.childrenIds = existingParent.childrenIds || [];
      if (!existingParent.childrenIds.includes(studentId)) {
        existingParent.childrenIds.push(studentId);
      }
    }
  } else if (parentName && parentPhone) {
    const parentBase = `parent.${parentName.toLowerCase().replace(/[^a-z0-9]/g, "") || "guardian"}`;
    let parentUsername = parentBase;
    let pAttempts = 0;
    while (users.some((x) => x.username && x.username.toLowerCase() === parentUsername.toLowerCase()) && pAttempts < 15) {
      parentUsername = `${parentBase}${Math.floor(100 + Math.random() * 900)}`;
      pAttempts++;
    }
    newParentPassword = generateSecureTemporaryPassword();
    parentId = `usr-parent-${Date.now().toString().slice(-5)}`;
    newParentUser = {
      id: parentId,
      name: parentName.trim(),
      phone: parentPhone.trim(),
      email: (parentEmail || `${parentUsername}@parent.nexusrana.edu`).trim(),
      role: "parent",
      username: parentUsername,
      password: bcrypt.hashSync(newParentPassword, 10),
      childrenIds: [studentId],
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(parentName)}`
    };
    users.push(newParentUser);
  }
  const hashedStudentPassword = bcrypt.hashSync(studPassword, 10);
  const newStudent = {
    id: studentId,
    name: name.trim(),
    phone: phone.trim(),
    email: studEmail,
    role: "student",
    username: studUsername,
    password: hashedStudentPassword,
    rollNo: rollNo || `NRES-${Date.now().toString().slice(-4)}`,
    classId,
    divisionId: divisionId || (divisions.find((d) => d.classId === classId)?.id || "div-10a"),
    parentId,
    bonusPoints: 100,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`
  };
  users.push(newStudent);
  saveStateToDisk();
  res.status(201).json({
    message: "Student account generated successfully",
    student: {
      ...publicUser(newStudent),
      password: studPassword,
      rawPassword: studPassword,
      rollNo: newStudent.rollNo,
      classId: newStudent.classId,
      divisionId: newStudent.divisionId
    },
    parent: newParentUser ? {
      ...publicUser(newParentUser),
      password: newParentPassword,
      rawPassword: newParentPassword
    } : null
  });
});
app.post("/api/teacher/parents", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { name, phone, email, studentIds, username, password } = req.body;
  const teacher = req.user.role === "teacher" ? req.user : users.find((u) => u.role === "teacher");
  if (!name || !phone) {
    return res.status(400).json({ error: "Parent Full Name and Mobile Contact are required." });
  }
  if (!Array.isArray(studentIds) || studentIds.length === 0) {
    return res.status(400).json({ error: "Please select at least one student ward from your classes to link with this parent." });
  }
  const assignedClassIds = /* @__PURE__ */ new Set();
  (teacher?.assignedSubjects || []).forEach((asg) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
  });
  const filterByClass = assignedClassIds.size > 0;
  const validStudents = users.filter((u) => u.role === "student" && studentIds.includes(u.id));
  if (validStudents.length === 0) {
    return res.status(400).json({ error: "None of the selected students exist." });
  }
  if (filterByClass) {
    const hasUnauthorized = validStudents.some((s) => !assignedClassIds.has(s.classId));
    if (hasUnauthorized) {
      return res.status(403).json({ error: "You can only link parents to students assigned to your classes." });
    }
  }
  if (password !== void 0 && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters long." });
  }
  const parentId = `usr-parent-${Date.now().toString().slice(-5)}`;
  const parentBase = `parent.${name.toLowerCase().replace(/[^a-z0-9]/g, "") || "guardian"}`;
  let parentUsername = (username || parentBase).trim();
  if (!username) {
    let attempts = 0;
    while (users.some((x) => x.username && x.username.toLowerCase() === parentUsername.toLowerCase()) && attempts < 15) {
      parentUsername = `${parentBase}${Math.floor(100 + Math.random() * 900)}`;
      attempts++;
    }
  } else if (users.some((x) => x.username && x.username.toLowerCase() === parentUsername.toLowerCase())) {
    return res.status(409).json({ error: `Username "${parentUsername}" is already taken.` });
  }
  const parentPassword = (password || "").trim() || generateSecureTemporaryPassword();
  const parentEmail = (email || `${parentUsername}@parent.nexusrana.edu`).trim();
  const hashedParentPassword = bcrypt.hashSync(parentPassword, 10);
  const newParentUser = {
    id: parentId,
    name: name.trim(),
    phone: phone.trim(),
    email: parentEmail,
    role: "parent",
    username: parentUsername,
    password: hashedParentPassword,
    childrenIds: validStudents.map((s) => s.id),
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`
  };
  users.push(newParentUser);
  validStudents.forEach((s) => {
    s.parentId = parentId;
  });
  saveStateToDisk();
  res.status(201).json({
    message: "Parent account registered and linked successfully",
    parent: {
      ...publicUser(newParentUser),
      password: parentPassword,
      rawPassword: parentPassword
    },
    linkedStudents: validStudents.map((s) => ({ id: s.id, name: s.name }))
  });
});
app.put("/api/teacher/users/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const teacher = req.user.role === "teacher" ? req.user : users.find((u) => u.role === "teacher");
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User record not found" });
  }
  const current = users[index];
  if (current.role !== "student" && current.role !== "parent") {
    return res.status(403).json({ error: "Teachers can only modify student and parent records" });
  }
  const assignedClassIds = /* @__PURE__ */ new Set();
  (teacher?.assignedSubjects || []).forEach((asg) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
  });
  const filterByClass = assignedClassIds.size > 0;
  const { name, phone, email, rollNo, classId, divisionId, password, parentId, childrenIds } = req.body;
  if (current.role === "student") {
    if (filterByClass && !assignedClassIds.has(current.classId)) {
      return res.status(403).json({ error: "You are not authorized to edit students outside your assigned classes." });
    }
    if (classId && filterByClass && !assignedClassIds.has(classId)) {
      return res.status(403).json({ error: "Cannot reassign student to a class you do not teach." });
    }
    if (parentId !== void 0) {
      if (current.parentId && current.parentId !== parentId) {
        const prevParent = users.find((u) => u.id === current.parentId && u.role === "parent");
        if (prevParent && prevParent.childrenIds) {
          prevParent.childrenIds = prevParent.childrenIds.filter((cid) => cid !== id);
        }
      }
      if (parentId) {
        const newParent = users.find((u) => u.id === parentId && u.role === "parent");
        if (newParent) {
          newParent.childrenIds = newParent.childrenIds || [];
          if (!newParent.childrenIds.includes(id)) {
            newParent.childrenIds.push(id);
          }
        }
      }
    }
    const updated = {
      ...current,
      ...name && { name: name.trim() },
      ...phone && { phone: phone.trim() },
      ...email && { email: email.trim() },
      ...rollNo && { rollNo: rollNo.trim() },
      ...classId && { classId },
      ...divisionId && { divisionId },
      parentId: parentId !== void 0 ? parentId || void 0 : current.parentId
    };
    if (password && typeof password === "string" && password.trim().length > 0) {
      const cleanPwd = password.trim();
      if (cleanPwd.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long." });
      }
      updated.password = bcrypt.hashSync(cleanPwd, 12);
      delete updated.rawPassword;
      updated.passwordChangedAt = (/* @__PURE__ */ new Date()).toISOString();
      updated.mustChangePassword = false;
    }
    users[index] = updated;
    saveStateToDisk();
    return res.json({ message: "Student updated successfully", user: publicUser(updated) });
  }
  if (current.role === "parent") {
    if (filterByClass) {
      const hasChildInTeacherClass = (current.childrenIds || []).some((cid) => {
        const stud = users.find((u) => u.id === cid);
        return stud && assignedClassIds.has(stud.classId);
      });
      if (!hasChildInTeacherClass && current.childrenIds?.length > 0) {
        return res.status(403).json({ error: "You are not authorized to edit parents outside your assigned classes." });
      }
    }
    if (Array.isArray(childrenIds)) {
      const oldChildren = current.childrenIds || [];
      oldChildren.forEach((cid) => {
        if (!childrenIds.includes(cid)) {
          const s = users.find((u) => u.id === cid && u.role === "student");
          if (s && s.parentId === id) {
            s.parentId = void 0;
          }
        }
      });
      childrenIds.forEach((cid) => {
        const s = users.find((u) => u.id === cid && u.role === "student");
        if (s) {
          s.parentId = id;
        }
      });
    }
    const updated = {
      ...current,
      ...name && { name: name.trim() },
      ...phone && { phone: phone.trim() },
      ...email && { email: email.trim() },
      ...Array.isArray(childrenIds) && { childrenIds }
    };
    if (password && typeof password === "string" && password.trim().length > 0) {
      const cleanPwd = password.trim();
      if (cleanPwd.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long." });
      }
      updated.password = bcrypt.hashSync(cleanPwd, 12);
      delete updated.rawPassword;
      updated.passwordChangedAt = (/* @__PURE__ */ new Date()).toISOString();
      updated.mustChangePassword = false;
    }
    users[index] = updated;
    saveStateToDisk();
    return res.json({ message: "Parent updated successfully", user: publicUser(updated) });
  }
  res.status(400).json({ error: "Invalid operation" });
});
app.delete("/api/teacher/users/:id", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const teacher = req.user.role === "teacher" ? req.user : users.find((u) => u.role === "teacher");
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User not found" });
  }
  const user = users[index];
  if (user.role !== "student" && user.role !== "parent") {
    return res.status(403).json({ error: "Teachers can only remove student and parent accounts" });
  }
  const assignedClassIds = /* @__PURE__ */ new Set();
  (teacher?.assignedSubjects || []).forEach((asg) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
  });
  const filterByClass = assignedClassIds.size > 0;
  if (user.role === "student" && filterByClass && !assignedClassIds.has(user.classId)) {
    return res.status(403).json({ error: "You cannot remove students from classes you do not teach." });
  }
  if (user.role === "parent" && filterByClass) {
    const hasChildInClass = (user.childrenIds || []).some((cid) => {
      const stud = users.find((u) => u.id === cid);
      return stud && assignedClassIds.has(stud.classId);
    });
    if (!hasChildInClass && (user.childrenIds || []).length > 0) {
      return res.status(403).json({ error: "You cannot remove parents without wards in your assigned classes." });
    }
  }
  const teacherName = req.body?.teacherName || teacher?.name || "Subject Teacher";
  deletedCredentialAudits.unshift({
    id: `del-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    deletedUserId: user.id,
    deletedUserName: user.name,
    role: user.role,
    identifier: user.rollNo || user.phone || user.username || user.email,
    deletedBy: `${teacherName} (Teacher)`,
    reason: req.body?.reason || "Roster update by class teacher"
  });
  if (deletedCredentialAudits.length > 50) deletedCredentialAudits.pop();
  if (user.role === "student" && user.parentId) {
    const p = users.find((u) => u.id === user.parentId);
    if (p && p.childrenIds) {
      p.childrenIds = p.childrenIds.filter((cid) => cid !== id);
    }
  }
  if (user.role === "parent") {
    users.forEach((u) => {
      if (u.role === "student" && u.parentId === id) {
        u.parentId = void 0;
      }
    });
  }
  users.splice(index, 1);
  res.json({ message: `${user.role === "student" ? "Student" : "Parent"} removed from class roster` });
});
app.post("/api/ai/study-tutor", requireAuth, async (req, res) => {
  const { message, studentClass, subject, history } = req.body;
  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "Message is required" });
  }
  try {
    const result = await geminiPool.answerStudyQuery({
      message,
      studentClass: studentClass || "Standard 10",
      subject: subject || "General Science & Mathematics",
      conversationHistory: history || []
    });
    res.json(result);
  } catch (err) {
    console.error("AI Study Tutor Error:", err);
    res.status(500).json({
      error: "Failed to process academic query",
      details: err?.message || "AI service unavailable"
    });
  }
});
app.post("/api/ai/generate-quiz", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const {
    chapterName,
    subject,
    classGrade,
    language,
    educationalBoard,
    difficultyLevel,
    totalQuestions
  } = req.body;
  if (!chapterName || !subject) {
    return res.status(400).json({ error: "Chapter Name and Subject are required for quiz generation" });
  }
  try {
    const generatedQuiz = await geminiPool.generateQuiz({
      chapterName,
      subject,
      classGrade: classGrade || "Standard 10",
      language: language || "English",
      educationalBoard: educationalBoard || "CBSE",
      difficultyLevel: difficultyLevel || "Medium",
      totalQuestions: totalQuestions ? parseInt(totalQuestions, 10) : 5
    });
    res.json({ quiz: generatedQuiz });
  } catch (err) {
    console.error("AI Quiz Generator Error:", err);
    res.status(500).json({
      error: "Failed to generate quiz",
      details: err?.message || "AI service error"
    });
  }
});
app.get("/api/ai/chat/config", (req, res) => {
  res.json({
    roles: [
      {
        id: "academic_tutor",
        name: "Academic Tutor (GyanMitra)",
        description: "Step-by-step explanations, syllabus doubts & formula guides for school subjects",
        defaultComplexity: "general",
        icon: "GraduationCap",
        quickPrompts: [
          "Explain Newton's Laws of Motion with real-life examples",
          "How do I solve quadratic equations using the quadratic formula?",
          "What is the difference between mitosis and meiosis?",
          "Tips to score well in English grammar and essay writing"
        ]
      },
      {
        id: "stem_specialist",
        name: "Deep STEM & Complex Reasoning",
        description: "Advanced mathematics, calculus, physics derivations & coding algorithms (Powered by gemini-3.1-pro-preview)",
        defaultComplexity: "complex",
        icon: "Brain",
        quickPrompts: [
          "Prove the Pythagorean Theorem using Euclidean geometry",
          "Derive the kinematic equation v\xB2 = u\xB2 + 2as step-by-step",
          "Explain Dijkstra's algorithm for shortest path in graphs",
          "Solve this stoichiometric mole-concept equation"
        ]
      },
      {
        id: "curriculum_creator",
        name: "Faculty Curriculum & Exam Assistant",
        description: "Assists teachers with lesson plans, question paper rubrics, and educational exercises",
        defaultComplexity: "complex",
        icon: "BookOpen",
        quickPrompts: [
          "Draft a 45-minute lesson plan for Class 10 Light Reflection",
          "Create 5 multi-tiered questions on Polynomials with solutions",
          "Design an active learning group activity for English prose",
          "Generate a grading rubric for a Science laboratory practical"
        ]
      },
      {
        id: "parent_advisor",
        name: "Parent Guidance & Student Counselor",
        description: "Advice for parents on study routines, exam stress management & developmental milestones",
        defaultComplexity: "general",
        icon: "HeartHandshake",
        quickPrompts: [
          "How can I help my child prepare for board exams without excessive stress?",
          "Strategies to reduce screen time and improve focused homework study habits",
          "How to effectively discuss term exam performance with subject teachers",
          "Nutritional and sleep recommendations during exam week"
        ]
      },
      {
        id: "school_admin",
        name: "Institutional Administration Officer",
        description: "Rapid drafting of school circulars, compliance notices & examination directives",
        defaultComplexity: "fast",
        icon: "Building2",
        quickPrompts: [
          "Draft a circular announcing the Mid-Term Examination schedule",
          "Compose a notice regarding upcoming parent-teacher conference (PTM)",
          "Generate institutional guidelines on examination hall conduct",
          "Draft a memo on monsoon school holiday schedule"
        ]
      }
    ],
    complexityTiers: [
      {
        id: "fast",
        name: "Fast Mode",
        model: "gemini-3-flash-preview",
        badge: "\u26A1 Fast (gemini-3-flash-preview)",
        description: "Ultra-low latency for quick definitions, rapid lookups & instant Q&A"
      },
      {
        id: "general",
        name: "Balanced Mode",
        model: "gemini-3.5-flash",
        badge: "\u2B50 General (gemini-3.5-flash)",
        description: "Optimal intelligence and speed for general study, tutoring & discussions"
      },
      {
        id: "complex",
        name: "Deep Reasoning Mode",
        model: "gemini-3.8-flash",
        badge: "\u{1F9E0} Complex (gemini-3.8-flash)",
        description: "Maximum depth for complex multi-step reasoning, mathematical proofs & syllabus design"
      }
    ]
  });
});
app.post("/api/ai/chat", requireAuth, async (req, res) => {
  const { message, history, roleId, taskComplexity, userContext } = req.body;
  if (!message || typeof message !== "string" || message.trim().length === 0) {
    return res.status(400).json({ error: "Valid message string is required" });
  }
  try {
    const result = await geminiPool.multiTurnChat({
      message: message.trim(),
      history: Array.isArray(history) ? history : [],
      roleId: roleId || "academic_tutor",
      taskComplexity: taskComplexity || "general",
      userContext: userContext || {}
    });
    res.json(result);
  } catch (err) {
    console.error("[API /api/ai/chat] Error handling chat message:", err);
    res.status(500).json({
      error: "Failed to process chat response",
      details: err?.message || "Gemini service encountered an issue",
      fallbackReply: "The AI tutor service is momentarily refreshing. Please retry your question."
    });
  }
});
app.get("/api/ai/threads", requireAuth, (req, res) => {
  const userId = req.user.id;
  enforceUserThreadRetention(userId);
  const userThreads = aiThreads.filter((t) => t.userId === userId).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  res.json({ threads: userThreads });
});
app.post("/api/ai/threads", requireAuth, (req, res) => {
  const userId = req.user.id;
  const { title, roleId, subject } = req.body;
  const newThread = {
    id: `thread-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    userId,
    title: (title || "New Academic Discussion").trim(),
    roleId: roleId || "academic_tutor",
    subject: subject || "General",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    messages: []
  };
  aiThreads.unshift(newThread);
  enforceUserThreadRetention(userId);
  res.status(201).json({ thread: newThread });
});
app.get("/api/ai/threads/:id", requireAuth, (req, res) => {
  const userId = req.user.id;
  const thread = aiThreads.find((t) => t.id === req.params.id);
  if (!thread) {
    return res.status(404).json({ error: "Conversation thread not found" });
  }
  if (thread.userId !== userId) {
    return res.status(403).json({ error: "Access denied: This conversation belongs to another user." });
  }
  res.json({ thread });
});
app.post("/api/ai/threads/:id/messages", requireAuth, async (req, res) => {
  const userId = req.user.id;
  const thread = aiThreads.find((t) => t.id === req.params.id);
  if (!thread) {
    return res.status(404).json({ error: "Conversation thread not found" });
  }
  if (thread.userId !== userId) {
    return res.status(403).json({ error: "Access denied: This conversation belongs to another user." });
  }
  const { message, taskComplexity, roleId } = req.body;
  if (!message || typeof message !== "string" || message.trim().length === 0) {
    return res.status(400).json({ error: "Message content is required" });
  }
  const userMsg = {
    id: `msg-${Date.now()}-u`,
    role: "user",
    content: message.trim(),
    timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  };
  thread.messages.push(userMsg);
  try {
    const user = users.find((u) => u.id === userId);
    const history = thread.messages.slice(0, -1).map((m) => ({
      role: m.role,
      content: m.content,
      text: m.content
    }));
    const aiResult = await geminiPool.multiTurnChat({
      message: message.trim(),
      history,
      roleId: roleId || thread.roleId || "academic_tutor",
      taskComplexity: taskComplexity || "general",
      userContext: {
        name: user?.name,
        role: user?.role,
        class: user?.classId,
        subject: thread.subject
      }
    });
    const modelMsg = {
      id: `msg-${Date.now()}-m`,
      role: "model",
      content: aiResult.reply,
      timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      modelUsed: aiResult.modelUsed,
      suggestedFollowUps: aiResult.suggestedFollowUps
    };
    thread.messages.push(modelMsg);
    thread.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (thread.title === "New Academic Discussion" && message.trim().length > 0) {
      thread.title = message.trim().slice(0, 36) + (message.trim().length > 36 ? "..." : "");
    }
    res.json({ message: modelMsg, thread });
  } catch (err) {
    console.error("[API /api/ai/threads/messages] Error calling Gemini:", err);
    res.status(500).json({
      error: "Failed to generate AI tutor response",
      details: err?.message || "Gemini service error"
    });
  }
});
app.delete("/api/ai/threads/:id", requireAuth, (req, res) => {
  const userId = req.user.id;
  const threadIndex = aiThreads.findIndex((t) => t.id === req.params.id);
  if (threadIndex === -1) {
    return res.status(404).json({ error: "Conversation thread not found" });
  }
  if (aiThreads[threadIndex].userId !== userId) {
    return res.status(403).json({ error: "Access denied: You cannot delete another user's thread." });
  }
  const deleted = aiThreads.splice(threadIndex, 1)[0];
  res.json({ message: "Conversation thread permanently deleted", threadId: deleted.id });
});
app.get("/api/admin/reports/school-analytics", requireAuth, requireRole("superadmin"), (req, res) => {
  const teachersCount = users.filter((u) => u.role === "teacher").length;
  const students = users.filter((u) => u.role === "student");
  const parentsCount = users.filter((u) => u.role === "parent").length;
  const allPercentages = submissions.map((s) => Number(s.percentage) || 0).filter((p) => !isNaN(p));
  const overallAverageScore = allPercentages.length > 0 ? Math.round(allPercentages.reduce((a, b) => a + b, 0) / allPercentages.length * 10) / 10 : 0;
  const overallPassCount = allPercentages.filter((p) => p >= 40).length;
  const overallPassRate = allPercentages.length > 0 ? Math.round(overallPassCount / allPercentages.length * 1e3) / 10 : 0;
  const studentAvgs = students.map((s) => {
    const sSubs = submissions.filter((sub) => sub.studentId === s.id);
    if (sSubs.length === 0) return null;
    return sSubs.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubs.length;
  }).filter((v) => v !== null);
  const gradeBuckets = [
    { grade: "A1", range: "91% - 100%", description: "Outstanding", min: 91, max: 100 },
    { grade: "A2", range: "81% - 90%", description: "Excellent", min: 81, max: 90.999 },
    { grade: "B1", range: "71% - 80%", description: "Very Good", min: 71, max: 80.999 },
    { grade: "B2", range: "61% - 70%", description: "Good", min: 61, max: 70.999 },
    { grade: "C1", range: "51% - 60%", description: "Fair", min: 51, max: 60.999 },
    { grade: "C2", range: "41% - 50%", description: "Average", min: 41, max: 50.999 },
    { grade: "D", range: "33% - 40%", description: "Pass Threshold", min: 33, max: 40.999 },
    { grade: "E", range: "Below 33%", description: "Remedial Support Required", min: 0, max: 32.999 }
  ];
  const totalGraded = studentAvgs.length || 1;
  const cbseGradeDistribution = gradeBuckets.map((b) => {
    const count = studentAvgs.filter((avg) => avg >= b.min && avg <= b.max).length;
    return {
      grade: b.grade,
      range: b.range,
      description: b.description,
      count,
      percentage: Math.round(count / totalGraded * 1e3) / 10
    };
  });
  const classDivisionStats = classes.map((c) => {
    const classDivs = divisions.filter((d) => d.classId === c.id);
    return {
      classId: c.id,
      className: c.name,
      divisions: classDivs.map((div) => {
        const divStudents = students.filter((s) => s.classId === c.id && s.divisionId === div.id);
        const divExams = exams.filter((ex) => ex.targetClassId === c.id || ex.classId === c.id);
        const divSubmissions = submissions.filter(
          (sub) => divStudents.some((s) => s.id === sub.studentId)
        );
        const avgScore = divSubmissions.length > 0 ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length) : 0;
        const passCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const passRate = divSubmissions.length > 0 ? Math.round(passCount / divSubmissions.length * 100) : 0;
        return {
          divisionId: div.id,
          divisionName: div.name,
          studentCount: divStudents.length,
          totalExamsConducted: divExams.length,
          totalSubmissions: divSubmissions.length,
          averageScorePercentage: avgScore,
          passRatePercentage: passRate
        };
      })
    };
  });
  const studentProgressList = students.map((s) => {
    const sSubmissions = submissions.filter((sub) => sub.studentId === s.id);
    const avgScore = sSubmissions.length > 0 ? Math.round(sSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubmissions.length) : 0;
    const cls = classes.find((c) => c.id === s.classId);
    const div = divisions.find((d) => d.id === s.divisionId);
    let standing = "No Attempts Yet";
    if (sSubmissions.length > 0) {
      standing = avgScore >= 90 ? "Diamond Scholar (Distinction)" : avgScore >= 75 ? "Gold Scholar (First Class)" : avgScore >= 60 ? "Silver Scholar (Second Class)" : avgScore >= 40 ? "Pass" : "Needs Improvement";
    }
    return {
      id: s.id,
      rollNo: s.rollNo || "N/A",
      name: s.name,
      className: cls?.name || "N/A",
      divisionName: div?.name || "N/A",
      examsAttempted: sSubmissions.length,
      averagePercentage: avgScore,
      bonusPoints: s.bonusPoints ?? 0,
      standing
    };
  });
  const subjectPerformance = subjects.map((subj) => {
    const subjExams = exams.filter((e) => e.subjectId === subj.id);
    const examIds = new Set(subjExams.map((e) => e.id));
    const subjSubmissions = submissions.filter((sub) => examIds.has(sub.examId));
    const avg = subjSubmissions.length > 0 ? Math.round(subjSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subjSubmissions.length) : 0;
    const passCount = subjSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
    const passRate = subjSubmissions.length > 0 ? Math.round(passCount / subjSubmissions.length * 100) : 0;
    return {
      subjectId: subj.id,
      subjectName: subj.name,
      subjectCode: subj.code,
      totalExams: subjExams.length,
      totalEvaluations: subjSubmissions.length,
      averageScore: avg,
      passRatePercentage: passRate
    };
  });
  const hierarchicalPerformance = classes.map((c) => {
    const classDivs = divisions.filter((d) => d.classId === c.id);
    const classStudents = students.filter((s) => s.classId === c.id);
    const classExams = exams.filter((ex) => ex.targetClassId === c.id || ex.classId === c.id);
    const classSubmissions = submissions.filter(
      (sub) => classStudents.some((s) => s.id === sub.studentId)
    );
    const classAvg = classSubmissions.length > 0 ? Math.round(classSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / classSubmissions.length) : 0;
    const classPassCount = classSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
    const classPassRate = classSubmissions.length > 0 ? Math.round(classPassCount / classSubmissions.length * 100) : 0;
    const divisionsData = classDivs.map((div) => {
      const divStudents = classStudents.filter((s) => s.divisionId === div.id);
      const divStudentIds = new Set(divStudents.map((s) => s.id));
      const divSubmissions = classSubmissions.filter((sub) => divStudentIds.has(sub.studentId));
      const divAvg = divSubmissions.length > 0 ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length) : 0;
      const divPassCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
      const divPassRate = divSubmissions.length > 0 ? Math.round(divPassCount / divSubmissions.length * 100) : 0;
      const subjectsData = subjects.map((subj) => {
        const subjExams = classExams.filter(
          (e) => e.subjectId === subj.id && (!e.targetDivisionId || e.targetDivisionId === "all" || e.targetDivisionId === div.id || e.divisionId === div.id)
        );
        const subjExamIds = new Set(subjExams.map((e) => e.id));
        const subjSubmissions = divSubmissions.filter(
          (sub) => subjExamIds.has(sub.examId) || sub.subjectName === subj.name || sub.subjectId === subj.id
        );
        const subCount = subjSubmissions.length;
        const avgScore = subCount > 0 ? Math.round(subjSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subCount) : 0;
        const passedCount = subjSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const passRate = subCount > 0 ? Math.round(passedCount / subCount * 100) : 0;
        const highestScore = subCount > 0 ? Math.max(...subjSubmissions.map((s) => Number(s.percentage) || 0)) : 0;
        const lowestScore = subCount > 0 ? Math.min(...subjSubmissions.map((s) => Number(s.percentage) || 0)) : 0;
        return {
          subjectId: subj.id,
          subjectName: subj.name,
          subjectCode: subj.code,
          icon: subj.icon || "BookOpen",
          totalExams: subjExams.length,
          totalEvaluations: subCount,
          averageScore: avgScore,
          passRatePercentage: passRate,
          highestScore,
          lowestScore,
          totalPassed: passedCount,
          totalFailed: subCount - passedCount
        };
      });
      return {
        divisionId: div.id,
        divisionName: div.name,
        roomNumber: div.roomNumber || "N/A",
        studentCount: divStudents.length,
        totalSubmissions: divSubmissions.length,
        averageScorePercentage: divAvg,
        passRatePercentage: divPassRate,
        subjects: subjectsData
      };
    });
    return {
      classId: c.id,
      className: c.name,
      level: c.level,
      totalDivisions: classDivs.length,
      totalStudents: classStudents.length,
      totalExams: classExams.length,
      totalSubmissions: classSubmissions.length,
      overallAverage: classAvg,
      overallPassRate: classPassRate,
      divisions: divisionsData
    };
  });
  const classDivisionBreakdown = classDivisionStats.flatMap(
    (cls) => cls.divisions.map((div) => ({
      className: cls.className,
      divisionName: div.divisionName,
      studentCount: div.studentCount,
      testsConducted: div.totalExamsConducted,
      totalSubmissions: div.totalSubmissions,
      averagePercentage: div.averageScorePercentage,
      passRate: div.passRatePercentage ?? 0
    }))
  );
  const cleanSubmissions = submissions.filter((s) => !s.cheatingFlagged).length;
  const windowBlurIncidents = cheatingAudits.filter((a) => a.action === "focus_loss" || a.action === "tab_switch").length;
  const fullscreenExits = cheatingAudits.filter((a) => a.action === "fullscreen_exit").length;
  const complianceRate = submissions.length > 0 ? Math.round(cleanSubmissions / submissions.length * 1e3) / 10 : 100;
  const schoolConfig = {
    schoolName: "Nexus Ranaji English Medium High School",
    boardAffiliation: "Central Board of Secondary Education (CBSE)",
    affiliationCode: "41029",
    schoolCode: "10482",
    academicYear: academicYears?.find((ay) => ay.isCurrent)?.name || "2025-2026"
  };
  res.json({
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    ...schoolConfig,
    reportReferenceNumber: `NRES/EXAM/${schoolConfig.academicYear.replace("-", "-")}/REP-${Date.now().toString().slice(-4)}`,
    examinationCycle: "Term 1 & Term 2 Annual Assessment Report",
    summary: {
      totalTeachers: teachersCount,
      totalStudents: students.length,
      totalParents: parentsCount,
      totalExamsConducted: exams.length,
      totalSubmissionsEvaluated: submissions.length,
      overallPassRate,
      overallAverageScore,
      totalActiveClasses: classes.length,
      totalDivisions: divisions.length,
      systemCheatingIncidents: cheatingAudits.length
    },
    overview: {
      totalTeachers: teachersCount,
      totalStudents: students.length,
      totalParents: parentsCount,
      totalExamsCreated: exams.length,
      totalSubmissionsRecorded: submissions.length,
      totalActiveClasses: classes.length,
      totalDivisions: divisions.length,
      systemCheatingIncidents: cheatingAudits.length
    },
    cbseGradeDistribution,
    proctoringAudit: {
      totalProctoredSessions: submissions.length,
      cleanSubmissions,
      flaggedViolations: cheatingAudits.length,
      windowBlurIncidents,
      fullscreenExits,
      complianceRate: `${complianceRate}%`
    },
    classDivisionBreakdown,
    classDivisionStats,
    studentProgressList: (() => {
      const { limit, offset } = parsePagination(req, 500, 2e3);
      return studentProgressList.slice(offset, offset + limit);
    })(),
    pagination: (() => {
      const { limit, offset } = parsePagination(req, 500, 2e3);
      return {
        total: studentProgressList.length,
        limit,
        offset,
        hasMore: offset + limit < studentProgressList.length
      };
    })(),
    subjectPerformance,
    hierarchicalPerformance
  });
});
app.get("/api/notifications", requireAuth, (req, res) => {
  const userId = req.user.id;
  const userRole = req.user.role;
  const userNotifications = (appNotifications || []).filter((n) => {
    if (!n.targetRole || n.targetRole === "all") return true;
    if (n.targetRole === userRole) return true;
    if (userRole === "parent" && n.targetRole === "student") return true;
    if (userId && n.targetUserId === userId) return true;
    return false;
  });
  const unreadCount = userNotifications.filter((n) => !n.read).length;
  const { items, pagination } = paginateArray(userNotifications, req);
  res.json({
    notifications: items,
    unreadCount,
    pagination,
    total: pagination.total
  });
});
app.patch("/api/notifications/:id/read", requireAuth, (req, res) => {
  const { id } = req.params;
  const notif = (appNotifications || []).find((n) => n.id === id);
  if (notif) {
    notif.read = true;
    return res.json({ success: true, notification: notif });
  }
  res.status(404).json({ error: "Notification not found" });
});
app.post("/api/notifications/read-all", requireAuth, (req, res) => {
  const userId = req.user.id;
  const userRole = req.user.role;
  (appNotifications || []).forEach((n) => {
    if (!n.targetRole || n.targetRole === "all" || n.targetRole === userRole || n.targetUserId === userId) {
      n.read = true;
    }
  });
  res.json({ success: true });
});
app.post("/api/notifications", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { title, message, category, targetRole, targetUserId, linkTab, linkId, metadata } = req.body;
  if (!title || !message) {
    return res.status(400).json({ error: "Title and message are required" });
  }
  const newNotif = {
    id: `notif-${Date.now()}`,
    title,
    message,
    category: category || "announcement",
    targetRole: targetRole || "all",
    targetUserId,
    linkTab: linkTab || "exams",
    linkId,
    metadata: metadata || {},
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    read: false
  };
  appNotifications.unshift(newNotif);
  res.status(201).json({ success: true, notification: newNotif });
});
app.post("/api/student/cheating-event", requireAuth, requireRole("student"), (req, res) => {
  const { examId, violationCount, reason } = req.body;
  const student = req.user;
  const exam = exams.find((e) => e.id === examId);
  const action = violationCount >= 3 ? "Flagged & Force-Submitted" : violationCount === 2 ? "Warning 2" : "Warning 1";
  cheatingAudits.unshift({
    id: `cht-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    studentId: student?.id || "usr-stud-1",
    studentName: student?.name || "Student Candidate",
    studentRollNo: student?.rollNo || "NRES-ST-001",
    examId: exam?.id || examId || "exam-active",
    examTitle: exam?.title || "Active Online Examination Session",
    violationCount: Number(violationCount) || 1,
    actionTaken: action,
    details: reason || `Window blur focus switch detected (#${violationCount})`
  });
  if (cheatingAudits.length > 500) cheatingAudits.pop();
  res.json({ message: "Window blur audit recorded", actionTaken: action });
});
app.get("/api/tickets", requireAuth, (req, res) => {
  const user = req.user;
  let list = supportTickets;
  if (user.role === "parent") {
    list = supportTickets.filter((t) => t.parentId === user.id);
  } else if (user.role === "teacher") {
    list = supportTickets.filter((t) => t.recipientId === user.id);
  } else if (user.role !== "superadmin") {
    return res.status(403).json({ error: "Not authorized to view support tickets" });
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ tickets: items, pagination, total: pagination.total });
});
app.post("/api/tickets", requireAuth, requireRole("parent", "superadmin"), (req, res) => {
  const { studentId, recipientId, subject, category, message, priority } = req.body;
  const parent = req.user.role === "parent" ? req.user : users.find((u) => u.id === req.body.parentId && u.role === "parent");
  if (!parent) {
    return res.status(400).json({ error: "Parent account is required to open a support ticket" });
  }
  const student = users.find((u) => u.id === studentId && u.role === "student");
  if (!student || !canParentAccessStudent(parent, student)) {
    return res.status(403).json({ error: "You may only open tickets for your linked children" });
  }
  const recipient = users.find((u) => u.id === recipientId);
  if (!subject || !message) {
    return res.status(400).json({ error: "Subject and message are required" });
  }
  const isDuplicate = supportTickets.some(
    (t) => t.parentId === parent.id && t.studentId === student.id && t.subject.trim().toLowerCase() === subject.trim().toLowerCase() && t.message.trim().toLowerCase() === message.trim().toLowerCase() && t.status === "Open"
  );
  if (isDuplicate) {
    return res.status(409).json({ error: "A ticket with this exact subject and message is already open. Please wait for faculty response." });
  }
  if (recipient && recipient.role !== "teacher") {
    return res.status(400).json({ error: "Inquiries must be directed to your child's assigned subject teachers, not management." });
  }
  const cls = classes.find((c) => c.id === student.classId);
  const div = divisions.find((d) => d.id === student.divisionId);
  const newTicket = {
    id: `tkt-${Date.now().toString().slice(-4)}`,
    parentId: parent.id,
    parentName: parent.name,
    studentId: student.id,
    studentName: student.name,
    studentClass: `${cls?.name || "N/A"} - ${div?.name || "N/A"}`,
    recipientId: recipient?.id || "",
    recipientName: recipient?.name || "Subject Teacher",
    recipientRole: "teacher",
    subject,
    category: category || "Subject Academic Query",
    message,
    status: "Open",
    priority: priority || "medium",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    replies: []
  };
  supportTickets.unshift(newTicket);
  saveStateToDisk();
  res.status(201).json({ message: "Support query submitted successfully", ticket: newTicket });
});
app.delete("/api/tickets/:id", requireAuth, (req, res) => {
  const { id } = req.params;
  const index = supportTickets.findIndex((t) => t.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "Ticket query not found" });
  }
  const ticket = supportTickets[index];
  const user = req.user;
  const canDelete = user.role === "superadmin" || user.role === "parent" && ticket.parentId === user.id || user.role === "teacher" && ticket.recipientId === user.id;
  if (!canDelete) {
    return res.status(403).json({ error: "Not authorized to delete this ticket" });
  }
  const deleted = supportTickets.splice(index, 1)[0];
  saveStateToDisk();
  res.json({ message: "Query record permanently deleted", ticket: deleted });
});
app.post("/api/tickets/:id/reply", requireAuth, (req, res) => {
  const { id } = req.params;
  const { message } = req.body;
  const sender = req.user;
  const ticket = supportTickets.find((t) => t.id === id);
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });
  if (!message) return res.status(400).json({ error: "Message cannot be empty" });
  const canReply = sender.role === "superadmin" || sender.role === "parent" && ticket.parentId === sender.id || sender.role === "teacher" && ticket.recipientId === sender.id;
  if (!canReply) {
    return res.status(403).json({ error: "Not authorized to reply to this ticket" });
  }
  const reply = {
    id: `rep-${Date.now()}`,
    senderId: sender.id,
    senderName: sender.name,
    senderRole: sender.role,
    message,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  ticket.replies = ticket.replies || [];
  ticket.replies.push(reply);
  ticket.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  if ((sender.role === "teacher" || sender.role === "superadmin") && ticket.status === "Open") {
    ticket.status = "In Progress";
  }
  saveStateToDisk();
  res.status(201).json({ message: "Reply added", ticket });
});
app.patch("/api/tickets/:id/status", requireAuth, requireRole("teacher", "superadmin"), (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  const ticket = supportTickets.find((t) => t.id === id);
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });
  const normStatus = typeof status === "string" ? status.toLowerCase() === "resolved" ? "Resolved" : status.toLowerCase() === "in progress" ? "In Progress" : status.toLowerCase() === "open" ? "Open" : status : status;
  if (!["Open", "In Progress", "Resolved"].includes(normStatus)) {
    return res.status(400).json({ error: "Invalid status. Must be Open, In Progress, or Resolved" });
  }
  ticket.status = normStatus;
  ticket.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  saveStateToDisk();
  res.json({ message: "Status updated", ticket });
});
app.post("/api/system/reset-demo", requireAuth, requireRole("superadmin"), (req, res) => {
  res.json({ message: "System state active" });
});
app.get("/api/database/status", requireAuth, requireRole("superadmin"), async (req, res) => {
  const configured = isDatabaseConfigured();
  const host = getDatabaseHost();
  const healthy = await healthCheck();
  res.json({
    configured,
    connected: configured ? healthy : true,
    engine: configured ? "supabase_postgres" : "local_json_ephemeral",
    host: host || "Local Container Storage",
    healthy,
    stats: {
      users: users.length,
      exams: exams.length,
      submissions: submissions.length,
      questions: questionBank.length,
      notices: schoolNotices.length
    }
  });
});
app.post("/api/database/connect", requireAuth, requireRole("superadmin"), (req, res) => {
  return res.status(403).json({
    error: "Runtime database configuration is disabled in production. Database connection is managed via environment variables (DATABASE_URL) only."
  });
});
app.post("/api/database/sync", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    if (!isDatabaseConfigured()) {
      return res.status(400).json({ error: "No PostgreSQL database is currently configured." });
    }
    const payload = getSystemStatePayload();
    const ok = await saveStateToPostgres(payload);
    if (!ok) {
      return res.status(500).json({ error: "Failed to write state snapshot to Supabase." });
    }
    res.json({
      success: true,
      message: "Successfully synchronized all system data to Supabase Cloud PostgreSQL!",
      timestamp: (/* @__PURE__ */ new Date()).toISOString()
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to sync with database" });
  }
});
app.post("/api/database/run-migrations", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    if (!isDatabaseConfigured()) {
      return res.status(400).json({ error: "Cannot run migrations without DATABASE_URL configured." });
    }
    const result = await runAllMigrations();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || "Migration execution failed" });
  }
});
app.get(["/healthz", "/api/health"], async (_req, res) => {
  try {
    const isHealthy = await healthCheck();
    if (isHealthy) {
      return res.status(200).json({ status: "ok" });
    } else {
      return res.status(503).json({ status: "unhealthy", error: "Database check failed" });
    }
  } catch (err) {
    return res.status(503).json({ status: "unhealthy", error: "Database unavailable" });
  }
});
app.all("/api/*", (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.method} ${req.path} not found` });
});
app.use((err, req, res, next) => {
  const requestId = req.requestId || `err_${Date.now()}`;
  console.error(JSON.stringify({
    event: "GLOBAL_ERROR_HANDLER",
    requestId,
    method: req.method,
    path: req.path,
    error: err?.message || "Internal Server Error",
    status: err?.status || 500
  }));
  if (res.headersSent) {
    return next(err);
  }
  res.status(err?.status || 500).json({
    error: err?.message || "Internal Server Error",
    requestId
  });
});
process.on("uncaughtException", (err) => {
  console.error(JSON.stringify({
    event: "UNCAUGHT_EXCEPTION",
    error: err.message,
    stack: err.stack,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  }));
  try {
    saveStateToDisk();
  } catch (e) {
  }
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({
    event: "UNHANDLED_REJECTION",
    reason: reason?.message || String(reason),
    stack: reason?.stack,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  }));
  try {
    saveStateToDisk();
  } catch (e) {
  }
  process.exit(1);
});
async function startServer() {
  const distPath = path2.join(process.cwd(), "dist");
  const distIndexPath = path2.join(distPath, "index.html");
  let distExists = fs2.existsSync(distIndexPath);
  if (!distExists && process.env.NODE_ENV === "production") {
    console.log("[Server] Production environment detected but dist/index.html not found. Building with Vite...");
    try {
      await viteBuild();
      distExists = fs2.existsSync(distIndexPath);
      console.log(`[Server] Vite build completed. distExists: ${distExists}`);
    } catch (buildErr) {
      console.error("[Server] On-startup Vite build failed:", buildErr);
    }
  }
  if (distExists) {
    console.log(`[Server] Serving production static files from: ${distPath}`);
    app.use(express.static(distPath));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api")) {
        return next();
      }
      if (fs2.existsSync(distIndexPath)) {
        res.sendFile(distIndexPath, (err) => {
          if (err && !res.headersSent) {
            console.error("[Server] Failed to send index.html:", err);
            res.status(500).send("Application loading error. Please refresh.");
          }
        });
      } else {
        res.status(503).send("Application is initializing, please refresh shortly.");
      }
    });
  } else {
    console.log("[Server] Mounting Vite development / on-demand middleware...");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  }
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Nexus Ranaji English School Server running on http://0.0.0.0:${PORT}`);
  });
  const gracefulShutdown = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(JSON.stringify({ event: "SHUTDOWN_SIGNAL_RECEIVED", signal }));
    saveStateToDisk();
    server.close(async () => {
      console.log(JSON.stringify({ event: "SERVER_HTTP_CLOSED" }));
      try {
        if (pool) {
          await pool.end();
        }
      } catch (e) {
      }
      process.exit(0);
    });
    setTimeout(() => {
      console.error(JSON.stringify({ event: "FORCED_SHUTDOWN_TIMEOUT" }));
      process.exit(1);
    }, 1e4).unref();
  };
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}
startServer();
export {
  GeminiServicePool,
  geminiPool
};
