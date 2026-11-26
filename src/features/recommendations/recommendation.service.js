import { ENUMS, HTTP_STATUS, RECOMMENDATION_ONE_TIME_KEY } from "#/utils/constants.js";
import { AppError } from "#/utils/appError.js";
import SuccessCenterSelection from "#/features/success-center-selections/success-center-selection.model.js";
import SuccessCenterProgram from "#/features/success-center-programs/success-center-program.model.js";
import SuccessProfile from "#/features/success-profiles/success-profile.model.js";
import Recommendation from "./recommendation.model.js";
import {
  resolveActivationRules,
  ruleValues,
  settingKeyForRule,
} from "./activation-rules.js";
import {
  calculateActivationPlan,
  resolveGoalAmount,
} from "./activation-calculation.js";
import { calculateProjections } from "./projection-calculation.js";
import { toParticipantView } from "./recommendation-effective.js";

const findOwnedSelection = async (selectionId, user) => {
  // Scoped to the owner: someone else's selection reads as "not found".
  const selection = await SuccessCenterSelection.findOne({
    _id: selectionId,
    userId: user._id,
  }).lean();
  if (!selection)
    throw new AppError("Selection not found", HTTP_STATUS.NOT_FOUND);
  return selection;
};

const CODE = ENUMS.ACTIVATION_ERROR_CODE;

/** 422 with a code the frontend can map to the right "fix this" action. */
const unprocessable = (message, code) =>
  new AppError(message, HTTP_STATUS.UNPROCESSABLE_ENTITY, [{ code }]);

/**
 * Projection start date: the activation payment date once paid, otherwise the
 * moment of calculation (i.e. "if you activated today").
 */
const isPaid = (selection) =>
  selection.activationStatus === ENUMS.SELECTION_ACTIVATION_STATUS.PAID;

const projectionBasisFor = (selection) =>
  isPaid(selection) &&
  selection.activationPaidAt
    ? {
        basis: ENUMS.PROJECTION_BASIS.ACTIVATION_PAID_DATE,
        basisDate: new Date(selection.activationPaidAt),
      }
    : { basis: ENUMS.PROJECTION_BASIS.CALCULATION_DATE, basisDate: new Date() };

/**
 * Upsert the single snapshot for a selection (a lost upsert race retries).
 * A new computed result needs a fresh admin review, so current overrides and
 * approval are cleared; the adminAdjustments history is kept. The chosen
 * option is cleared unless the caller passes one that still fits.
 */
const saveSnapshot = async (selectionId, fields, { keepSelectedOption } = {}) => {
  const write = () =>
    Recommendation.findOneAndUpdate(
      { selectionId },
      {
        $set: {
          ...fields,
          selectionId,
          adminAdjusted: false,
          adminOverrides: [],
          reviewStatus: ENUMS.RECOMMENDATION_REVIEW_STATUS.PENDING_REVIEW,
          ...(keepSelectedOption && { selectedOption: keepSelectedOption }),
        },
        // A previously chosen plan may not exist in the new options.
        $unset: {
          ...(!keepSelectedOption && { selectedOption: 1 }),
          approvedBy: 1,
          approvedAt: 1,
          adjustmentReason: 1,
        },
      },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );
  try {
    return await write();
  } catch (err) {
    if (err.code === 11000) return write();
    throw err;
  }
};

/**
 * Everything a plan is built from, with the same checks the participant sees
 * when calculating. Planning-only programs return { planningOnly: true }.
 */
const loadPlanInputs = async (selection, user) => {
  if (selection.status !== ENUMS.SUCCESS_CENTER_SELECTION_STATUS.ACTIVE)
    throw unprocessable("This selection has been removed.", CODE.SELECTION_REMOVED);

  const program = await SuccessCenterProgram.findById(selection.programId)
    .select("name programType goalNature activationRules updatedAt")
    .lean();
  if (!program)
    throw new AppError("Success Center program not found", HTTP_STATUS.NOT_FOUND);

  if (program.programType === ENUMS.SUCCESS_CENTER_PROGRAM_TYPE.PLANNING)
    return { planningOnly: true, program };

  const profile = await SuccessProfile.findOne({ userId: user._id })
    .select("financials status")
    .lean();
  if (!profile)
    throw unprocessable(
      "Create your Success Profile before calculating activation.",
      CODE.PROFILE_REQUIRED,
    );
  // A plan from half-answered figures would count unanswered costs as $0.
  if (profile.status !== ENUMS.SUCCESS_PROFILE_STATUS.COMPLETE)
    throw unprocessable(
      "Complete and confirm your Success Profile before calculating activation.",
      CODE.PROFILE_INCOMPLETE,
    );
  if (!(profile.financials?.netMonthlyIncome > 0))
    throw unprocessable(
      "Add your net monthly income to your Success Profile before calculating activation.",
      CODE.INCOME_REQUIRED,
    );

  const goalAmount = resolveGoalAmount(selection);
  if (goalAmount == null)
    throw unprocessable(
      "A goal amount is required for this selection (or a verified quote amount when pricing is verified).",
      CODE.GOAL_AMOUNT_REQUIRED,
    );

  const { resolved, settingsUsed } = await resolveActivationRules(program);
  return { program, profile, goalAmount, resolved, settingsUsed };
};

const buildPlan = ({ program, profile, goalAmount, resolved }, projectionBasis) =>
  calculateActivationPlan({
    goalAmount,
    financials: profile.financials,
    rules: ruleValues(resolved),
    projectionContext: { goalNature: program.goalNature, ...projectionBasis },
  });

const snapshotFields = (plan, { program, resolved, settingsUsed }, userId) => ({
  userId,
  inputSnapshot: plan.inputSnapshot,
  options: plan.options,
  oneTimeOption: plan.oneTimeOption,
  projection: {
    ...plan.projection,
    // Report missing rules by the settings key an admin would set.
    missingRules: plan.projection.missingRules.map(settingKeyForRule),
  },
  affordabilityStatus: plan.affordabilityStatus,
  suggestedAlternatives: plan.suggestedAlternatives,
  rulesVersionUsed: {
    resolvedRules: resolved,
    settings: settingsUsed,
    programUpdatedAt: program.updatedAt,
  },
});

export const calculateForSelection = async (selectionId, user) => {
  const selection = await findOwnedSelection(selectionId, user);
  const inputs = await loadPlanInputs(selection, user);
  if (inputs.planningOnly) {
    return {
      success: true,
      message: "This is a planning-only program — no activation or payment is needed.",
      data: {
        activationRequired: false,
        selectionId: selection._id,
        programType: inputs.program.programType,
      },
    };
  }

  // An admin's adjustment (e.g. "not eligible yet", a lowered payment) stays
  // in force until an admin resets it — recalculating can't undo it.
  const existing = await Recommendation.findOne({ selectionId: selection._id })
    .select("adminOverrides")
    .lean();
  if (existing?.adminOverrides?.length)
    throw new AppError(
      "Our team has reviewed and adjusted this plan, so it can't be recalculated here. Contact support if your circumstances have changed.",
      HTTP_STATUS.CONFLICT,
      [{ code: CODE.PLAN_LOCKED }],
    );

  // A paid plan keeps what was paid; recalculating only updates its dates.
  if (isPaid(selection) && existing) {
    const stored = await Recommendation.findOne({ selectionId: selection._id }).lean();
    const recommendation =
      (await refreshPaidProjections(stored, inputs, selection)) ?? stored;
    const first = recommendation.options[0];
    return {
      success: true,
      message: "Your activation is paid, so only the projected dates were updated",
      data: {
        activationRequired: true,
        goalAmount: first?.totalGoal ?? null,
        activationPercentage: first?.activationPercentage ?? null,
        totalActivationRequirement: recommendation.oneTimeOption.totalActivationRequirement,
        recommendation: toParticipantView(recommendation),
      },
    };
  }

  const plan = buildPlan(inputs, projectionBasisFor(selection));
  const recommendation = await saveSnapshot(
    selection._id,
    snapshotFields(plan, inputs, user._id),
  );

  return {
    success: true,
    message: "Activation plan calculated successfully",
    data: {
      activationRequired: true,
      goalAmount: plan.goalAmount,
      activationPercentage: plan.activationPercentage,
      totalActivationRequirement: plan.totalActivationRequirement,
      recommendation: toParticipantView(recommendation),
    },
  };
};

const SELECTABLE_STATUSES = [
  ENUMS.RECOMMENDATION_AFFORDABILITY_STATUS.ELIGIBLE,
  ENUMS.RECOMMENDATION_AFFORDABILITY_STATUS.ELIGIBLE_WITH_ADJUSTMENT,
];

/**
 * Records the option the participant chose (a paced label or "one_time"),
 * against the EFFECTIVE plan: the status must allow proceeding and the option
 * must fit (monthly payment within safe capacity / one-time within savings).
 */
export const selectOptionForSelection = async (selectionId, option, user) => {
  const selection = await findOwnedSelection(selectionId, user);
  if (selection.activationStatus === ENUMS.SELECTION_ACTIVATION_STATUS.PAID)
    throw unprocessable("This program's activation is already paid.", CODE.ACTIVATION_ALREADY_PAID);
  const recommendation = await Recommendation.findOne({ selectionId });
  if (!recommendation)
    throw new AppError(
      "No activation plan has been calculated for this selection yet",
      HTTP_STATUS.NOT_FOUND,
    );

  const view = toParticipantView(recommendation);
  const chosen =
    option === RECOMMENDATION_ONE_TIME_KEY
      ? view.oneTimeOption
      : view.options.find((item) => item.label === option);
  if (!chosen)
    throw unprocessable("That option isn't part of your plan.", CODE.OPTION_NOT_AVAILABLE);
  if (!SELECTABLE_STATUSES.includes(view.affordabilityStatus) || chosen.affordable === false)
    throw unprocessable(
      "That option doesn't fit your budget right now — see the suggestions on your plan.",
      CODE.OPTION_NOT_AVAILABLE,
    );

  recommendation.selectedOption = option;
  recommendation.selectedOptionAt = new Date();
  await recommendation.save();
  return {
    success: true,
    message: "Option selected",
    data: toParticipantView(recommendation),
  };
};

/* --- Automatic refresh when the plan is opened --- */

// Values the participant sees; a difference means the stored plan is stale.
const projectionDates = (projection) => [
  projection?.status ?? null,
  ...[
    projection?.growthPeriodStartDate,
    projection?.growthPeriodCompletionDate,
    projection?.eligibilityDate,
    projection?.activationCompletionDate,
    projection?.estimatedFundingRange?.earliest,
    projection?.estimatedFundingRange?.latest,
  ].map((date) => (date ? new Date(date).toISOString() : null)),
];

const sortedKeys = (object) =>
  Object.fromEntries(Object.keys(object ?? {}).sort().map((key) => [key, object[key]]));

const planFingerprint = (plan) =>
  JSON.stringify({
    options: plan.options.map((option) => [
      option.label,
      option.planTermMonths,
      option.months,
      option.scheduledPayment,
      option.finalPayment ?? null,
      option.totalActivationRequirement,
      option.activationPercentage,
      option.totalGoal,
      option.affordable,
      projectionDates(option.projection),
    ]),
    oneTime: [
      plan.oneTimeOption?.totalActivationRequirement,
      plan.oneTimeOption?.affordable,
      projectionDates(plan.oneTimeOption?.projection),
    ],
    status: plan.affordabilityStatus,
    projection: [plan.projection?.status, plan.projection?.missingRules?.length ?? 0],
    inputs: sortedKeys(plan.inputSnapshot),
  });

const projectionsFingerprint = ({ projection, options, oneTimeOption }) =>
  JSON.stringify([
    projection?.status,
    projection?.basis,
    projection?.basisDate ? new Date(projection.basisDate).toISOString() : null,
    options.map((option) => projectionDates(option.projection)),
    projectionDates(oneTimeOption?.projection),
  ]);

/**
 * After payment the amounts are what was paid, so only the projected dates
 * follow the current timeline rules, counted from the payment date. Plans
 * paid before the paid option was recorded get it here (one-time is the only
 * option checkout charges today).
 */
const refreshPaidProjections = async (recommendation, inputs, selection) => {
  const { projection, optionProjections, oneTimeProjection } = calculateProjections({
    options: recommendation.options,
    rules: ruleValues(inputs.resolved),
    goalNature: inputs.program.goalNature,
    ...projectionBasisFor(selection),
  });
  const refreshed = {
    projection: {
      ...projection,
      missingRules: projection.missingRules.map(settingKeyForRule),
    },
    options: recommendation.options.map((option, index) => ({
      ...option,
      projection: optionProjections[index],
    })),
    oneTimeOption: { ...recommendation.oneTimeOption, projection: oneTimeProjection },
  };
  const missingPaidOption = !recommendation.selectedOption;
  if (
    !missingPaidOption &&
    projectionsFingerprint(refreshed) === projectionsFingerprint(recommendation)
  )
    return null;

  const $set = {
    projection: refreshed.projection,
    "oneTimeOption.projection": oneTimeProjection,
    ...(missingPaidOption && {
      selectedOption: RECOMMENDATION_ONE_TIME_KEY,
      selectedOptionAt: selection.activationPaidAt ?? new Date(),
    }),
  };
  optionProjections.forEach((optionProjection, index) => {
    $set[`options.${index}.projection`] = optionProjection;
  });
  return Recommendation.findOneAndUpdate({ _id: recommendation._id }, { $set }, { new: true }).lean();
};

/**
 * Unpaid: rebuild the whole plan when its settings, program rules, Success
 * Profile or goal changed. Compared on the stored start date, so an unchanged
 * plan isn't rewritten just because a day has passed.
 */
const refreshUnpaidPlan = async (recommendation, inputs, selection) => {
  const storedBasis =
    recommendation.projection?.basis === ENUMS.PROJECTION_BASIS.CALCULATION_DATE &&
    recommendation.projection?.basisDate
      ? {
          basis: ENUMS.PROJECTION_BASIS.CALCULATION_DATE,
          basisDate: new Date(recommendation.projection.basisDate),
        }
      : projectionBasisFor(selection);
  if (planFingerprint(buildPlan(inputs, storedBasis)) === planFingerprint(recommendation))
    return null;

  const plan = buildPlan(inputs, projectionBasisFor(selection));
  // Keep the participant's choice when it's still in the plan and still fits.
  const chosen = recommendation.selectedOption;
  const stillFits =
    chosen === RECOMMENDATION_ONE_TIME_KEY
      ? plan.oneTimeOption.affordable
      : plan.options.some((option) => option.label === chosen && option.affordable);
  return saveSnapshot(selection._id, snapshotFields(plan, inputs, recommendation.userId), {
    keepSelectedOption: chosen && stillFits && SELECTABLE_STATUSES.includes(plan.affordabilityStatus)
      ? chosen
      : undefined,
  });
};

/**
 * Opening the plan brings it up to date with the current rules, profile and
 * payment date. Plans an admin adjusted or approved stay as reviewed, and a
 * plan that can't be rebuilt right now (e.g. profile reopened) is shown as
 * stored; the participant can still press Recalculate to see why.
 */
const refreshStalePlan = async (recommendation, selection, user) => {
  if (
    recommendation.adminOverrides?.length ||
    recommendation.reviewStatus === ENUMS.RECOMMENDATION_REVIEW_STATUS.APPROVED
  )
    return null;
  try {
    const inputs = await loadPlanInputs(selection, user);
    if (inputs.planningOnly) return null;
    return isPaid(selection)
      ? await refreshPaidProjections(recommendation, inputs, selection)
      : await refreshUnpaidPlan(recommendation, inputs, selection);
  } catch (error) {
    if (!(error instanceof AppError)) console.error("Plan refresh failed:", error);
    return null;
  }
};

export const getForSelection = async (selectionId, user) => {
  const selection = await findOwnedSelection(selectionId, user);
  const stored = await Recommendation.findOne({ selectionId }).lean();
  if (!stored)
    throw new AppError(
      "No activation plan has been calculated for this selection yet",
      HTTP_STATUS.NOT_FOUND,
    );
  const recommendation = (await refreshStalePlan(stored, selection, user)) ?? stored;
  return {
    success: true,
    message: "Activation plan retrieved successfully",
    // Effective figures: admin overrides applied, computed originals hidden.
    data: toParticipantView(recommendation),
  };
};
