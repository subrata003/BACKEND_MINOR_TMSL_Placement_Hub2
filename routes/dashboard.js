const router = require('express').Router();
const Student = require('../models/Student');
const Company = require('../models/Company');
const Job = require('../models/Job');
const Application = require('../models/Application');
const Interview = require('../models/Interview');
const Result = require('../models/Result');
const { protect, authorize } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { checkEligibility } = require('../utils/eligibility');

router.use(protect);

// ── Admin dashboard ──────────────────────────────────────────────
router.get('/admin', authorize('admin'), asyncHandler(async (req, res) => {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const [
    students, companies, jobs,
    activeJobs, expiredJobs, closedJobs,
    applications, placed, upcomingInterviews,
    totalSelected, totalRejected, resultsDeclared,
    round1Apps, round2Apps,
    recentApplications, upcomingSchedule, activeDrives,
  ] = await Promise.all([
    Student.countDocuments(),
    Company.countDocuments(),
    Job.countDocuments(),
    Job.countDocuments({ status: 'Open', deadline: { $gte: now } }),
    Job.countDocuments({ $or: [{ status: 'Expired' }, { status: 'Open', deadline: { $lt: now } }] }),
    Job.countDocuments({ status: 'Closed' }),
    Application.countDocuments(),
    Student.countDocuments({ placementStatus: 'Placed' }),
    Interview.countDocuments({ date: { $gte: todayStart }, status: 'Scheduled' }),
    Application.countDocuments({ status: 'Selected' }),
    Application.countDocuments({ status: 'Rejected' }),
    Job.countDocuments({ resultDeclared: true }),
    Application.countDocuments({ currentRound: 1, status: { $nin: ['Rejected', 'Withdrawn'] } }),
    Application.countDocuments({ currentRound: { $gte: 2 }, status: { $nin: ['Rejected', 'Withdrawn'] } }),
    Application.find()
      .sort({ createdAt: -1 })
      .limit(5)
      .populate('student', 'name rollNumber department')
      .populate({ path: 'job', select: 'title company', populate: { path: 'company', select: 'name' } })
      .lean(),
    Interview.find({ date: { $gte: todayStart }, status: 'Scheduled' })
      .sort({ date: 1 })
      .limit(5)
      .populate('student', 'name rollNumber')
      .populate({ path: 'job', select: 'title company', populate: { path: 'company', select: 'name' } })
      .lean(),
    Job.find({ status: 'Open', deadline: { $gte: now } })
      .sort({ deadline: 1 })
      .limit(5)
      .populate('company', 'name')
      .lean(),
  ]);

  res.json({
    students, companies, jobs,
    activeJobs, expiredJobs, closedJobs,
    applications, placed, upcomingInterviews,
    totalSelected, totalRejected, resultsDeclared,
    round1Shortlisted: round1Apps, round2Shortlisted: round2Apps,
    placementRate: students ? Math.round((placed / students) * 100) : 0,
    recentApplications,
    upcomingSchedule,
    activeDrives,
  });
}));

// ── Admin reports ─────────────────────────────────────────────────
router.get('/reports', authorize('admin'), asyncHandler(async (req, res) => {

  // Unified year filter: accepts ?year= or ?passingYear=, and ?year=all
  const yearParam = req.query.year ?? req.query.passingYear;
  const hasYearFilter = Boolean(yearParam && yearParam !== 'all');
  const selectedYear = Number(yearParam) || new Date().getFullYear();
  const currentYear = selectedYear;
  const previousYear = selectedYear - 1;

  // Run all database queries simultaneously
  const [
    departmentData,
    byCompany,
    pkg,
    byStatus,
    companyHistory,
    distinctYears,
    batchApplications,
    batchResults,
  ] = await Promise.all([

    // 1. Department-wise student and placement report
    Student.aggregate([
      {
        $match: {
          passingYear: { $exists: true, $ne: null }
        }
      },
      {
        $group: {
          _id: {
            department: {
              $ifNull: ['$department', 'Unspecified']
            },
            year: '$passingYear'
          },

          totalStudents: { $sum: 1 },

          placedStudents: {
            $sum: {
              $cond: [
                { $eq: ['$placementStatus', 'Placed'] },
                1,
                0
              ]
            }
          }
        }
      },
      {
        $project: {
          department: '$_id.department',
          year: '$_id.year',
          totalStudents: 1,
          placedStudents: 1,

          notPlaced: {
            $subtract: ['$totalStudents', '$placedStudents']
          },

          placementPercentage: {
            $cond: [
              { $gt: ['$totalStudents', 0] },
              {
                $round: [
                  {
                    $multiply: [
                      {
                        $divide: [
                          '$placedStudents',
                          '$totalStudents'
                        ]
                      },
                      100
                    ]
                  },
                  2
                ]
              },
              0
            ]
          },

          unplacedPercentage: {
            $cond: [
              { $gt: ['$totalStudents', 0] },
              {
                $round: [
                  {
                    $multiply: [
                      {
                        $divide: [
                          { $subtract: ['$totalStudents', '$placedStudents'] },
                          '$totalStudents'
                        ]
                      },
                      100
                    ]
                  },
                  2
                ]
              },
              0
            ]
          }
        }
      },
      { $sort: { year: 1, department: 1 } }
    ]),

    // 2. Company-wise selected students
    Result.aggregate([
      {
        $match: {
          status: 'Selected'
        }
      },
      {
        $lookup: {
          from: 'students',
          localField: 'student',
          foreignField: '_id',
          as: 'student'
        }
      },
      { $unwind: '$student' },

      // Previous passing-year batch
      {
        $match: {
          'student.passingYear': previousYear
        }
      },
      {
        $lookup: {
          from: 'students',
          localField: 'student',
          foreignField: '_id',
          as: 'studentDoc'
        }
      },
      { $unwind: '$studentDoc' },

      ...(hasYearFilter
        ? [{ $match: { 'studentDoc.passingYear': currentYear } }]
        : []),

      {
        $lookup: {
          from: 'jobs',
          localField: 'job',
          foreignField: '_id',
          as: 'job'
        }
      },
      { $unwind: '$job' },
      {
        $lookup: {
          from: 'companies',
          localField: 'job.company',
          foreignField: '_id',
          as: 'company'
        }
      },
      { $unwind: '$company' },
      {
        $group: {
          _id: '$company.name',
          companyId: { $first: '$company._id' },
          selected: { $sum: 1 },
          avgPackage: { $avg: '$package' }
        }
      },
      { $sort: { selected: -1 } }
    ]),

    // 3. Package statistics (filtered by student passingYear when a year is selected)
    Result.aggregate([
      {
        $match: {
          status: 'Selected',
          package: { $ne: null }
        }
      },
      ...(hasYearFilter
        ? [
            {
              $lookup: {
                from: 'students',
                localField: 'student',
                foreignField: '_id',
                as: 'studentDoc'
              }
            },
            { $unwind: '$studentDoc' },
            { $match: { 'studentDoc.passingYear': currentYear } }
          ]
        : []),
      {
        $group: {
          _id: null,
          highest: { $max: '$package' },
          average: { $avg: '$package' },
          lowest: { $min: '$package' }
        }
      }
    ]),

    // 4. Application status report (filtered by student passingYear when a year is selected)
    Application.aggregate([
      ...(hasYearFilter
        ? [
            {
              $lookup: {
                from: 'students',
                localField: 'student',
                foreignField: '_id',
                as: 'studentDoc'
              }
            },
            { $unwind: '$studentDoc' },
            { $match: { 'studentDoc.passingYear': currentYear } }
          ]
        : []),
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 }
        }
      }
    ]),

    // 5. Company tracking according to batch posted jobs (eligibility.passingYear, fallback to createdAt year)
    Job.aggregate([
      {
        $lookup: {
          from: 'companies',
          localField: 'company',
          foreignField: '_id',
          as: 'company'
        }
      },
      { $unwind: '$company' },

      {
        $addFields: {
          batchYear: {
            $toInt: {
              $ifNull: [
                '$eligibility.passingYear',
                {
                  $year: {
                    date: '$createdAt',
                    timezone: 'Asia/Kolkata'
                  }
                }
              ]
            }
          }
        }
      },

      ...(hasYearFilter
        ? [{ $match: { batchYear: { $lte: selectedYear } } }]
        : [{ $match: { batchYear: { $exists: true, $ne: null } } }]),

      {
        $group: {
          _id: {
            companyId: '$company._id',
            companyName: '$company.name',
            year: '$batchYear'
          },
          totalJobs: { $sum: 1 }
        }
      },

      { $sort: { '_id.year': 1 } }
    ]),

    Student.distinct('passingYear', { passingYear: { $exists: true, $ne: null } }),

    // 6. Batch-wise application counts
    Application.aggregate([
      {
        $lookup: {
          from: 'students',
          localField: 'student',
          foreignField: '_id',
          as: 'studentDoc'
        }
      },
      { $unwind: '$studentDoc' },
      { $match: { 'studentDoc.passingYear': { $exists: true, $ne: null } } },
      {
        $group: {
          _id: '$studentDoc.passingYear',
          applications: { $sum: 1 }
        }
      }
    ]),

    // 7. Batch-wise selected results, packages, and hiring companies
    Result.aggregate([
      { $match: { status: 'Selected' } },
      {
        $lookup: {
          from: 'students',
          localField: 'student',
          foreignField: '_id',
          as: 'studentDoc'
        }
      },
      { $unwind: '$studentDoc' },
      { $match: { 'studentDoc.passingYear': { $exists: true, $ne: null } } },
      {
        $lookup: {
          from: 'jobs',
          localField: 'job',
          foreignField: '_id',
          as: 'jobDoc'
        }
      },
      { $unwind: { path: '$jobDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          localField: 'jobDoc.company',
          foreignField: '_id',
          as: 'companyDoc'
        }
      },
      { $unwind: { path: '$companyDoc', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: '$studentDoc.passingYear',
          selectedOffers: { $sum: 1 },
          highestPackage: { $max: '$package' },
          avgPackage: { $avg: '$package' },
          companies: { $addToSet: '$companyDoc.name' }
        }
      }
    ])

  ]);

  // 6. Format department-wise report
  const departmentReport = departmentData.map(item => ({
    department: item.department,
    year: item.year,
    totalStudents: item.totalStudents,
    placedStudents: item.placedStudents,
    notPlaced: item.notPlaced,
    placementPercentage: item.placementPercentage,
    unplacedPercentage: item.unplacedPercentage
  }));

  // 7. Previous year vs current year comparison
  const yearComparison = departmentReport
    .filter(item => item.year === currentYear)
    .map(current => {

      const previous = departmentReport.find(item =>
        item.department === current.department &&
        item.year === previousYear
      );

      const previousPlaced = previous?.placedStudents || 0;

      const difference =
        current.placedStudents - previousPlaced;

      return {
        department: current.department,

        previousYear,
        currentYear,

        previousTotalStudents: previous?.totalStudents || 0,
        currentTotalStudents: current.totalStudents,

        previousPlacedStudents: previousPlaced,
        currentPlacedStudents: current.placedStudents,

        placedDifference: difference,

        // Growth in actual placed students
        placedGrowthPercentage: previousPlaced > 0
          ? Number(
            ((difference / previousPlaced) * 100).toFixed(2)
          )
          : null,

        previousPlacementPercentage:
          previous?.placementPercentage || 0,

        currentPlacementPercentage:
          current.placementPercentage,

        // Difference in percentage points
        percentagePointChange: Number(
          (
            current.placementPercentage -
            (previous?.placementPercentage || 0)
          ).toFixed(2)
        ),

        status: difference > 0
          ? 'Improved'
          : difference < 0
            ? 'Declined'
            : 'No Change'
      };
    });

  // 8. Company tracking according to batch posted jobs (eligibility.passingYear)
  const currentCompanies = companyHistory.filter(
    item => Number(item._id.year) === selectedYear
  );

  const previousCompanies = companyHistory.filter(
    item => Number(item._id.year) === previousYear
  );

  const currentIds = new Set(
    currentCompanies.map(item => String(item._id.companyId))
  );

  const previousIds = new Set(
    previousCompanies.map(item => String(item._id.companyId))
  );

  // Existing companies
  const existingCompanies = currentCompanies
    .filter(item =>
      previousIds.has(String(item._id.companyId))
    )
    .map(item => ({
      companyId: item._id.companyId,
      companyName: item._id.companyName,
      previousYear,
      currentYear: selectedYear,
      previousYearPresent: true,
      currentYearPresent: true,
      totalJobs: item.totalJobs || 0,
      status: "Existing"
    }));

  // Missing companies
  const missingCompanies = previousCompanies
    .filter(item =>
      !currentIds.has(String(item._id.companyId))
    )
    .map(item => ({
      companyId: item._id.companyId,
      companyName: item._id.companyName,
      previousYear,
      currentYear: selectedYear,
      previousYearPresent: true,
      currentYearPresent: false,
      totalJobs: item.totalJobs || 0,
      status: "Missing"
    }));

  // New or returning companies
  const newOrReturning = currentCompanies.filter(
    item => !previousIds.has(String(item._id.companyId))
  );

  // New companies
  const newCompanies = newOrReturning
    .filter(item =>
      !companyHistory.some(old =>
        String(old._id.companyId) === String(item._id.companyId) &&
        Number(old._id.year) < previousYear
      )
    )
    .map(item => ({
      companyId: item._id.companyId,
      companyName: item._id.companyName,
      previousYear,
      currentYear: selectedYear,
      previousYearPresent: false,
      currentYearPresent: true,
      totalJobs: item.totalJobs || 0,
      status: "New"
    }));

  // Returned companies
  const returnedCompanies = newOrReturning
    .filter(item =>
      companyHistory.some(old =>
        String(old._id.companyId) === String(item._id.companyId) &&
        Number(old._id.year) < previousYear
      )
    )
    .map(item => ({
      companyId: item._id.companyId,
      companyName: item._id.companyName,
      previousYear,
      currentYear: selectedYear,
      previousYearPresent: false,
      currentYearPresent: true,
      totalJobs: item.totalJobs || 0,
      status: "Returned"
    }));

  const companyTracking = {
    previousYear,
    currentYear: selectedYear,
    existingCompanies,
    missingCompanies,
    newCompanies,
    returnedCompanies
  };

  // 9. Preserve existing byDepartment report format
  const byDepartment = departmentReport.map(item => ({
    _id: {
      department: item.department,
      year: item.year
    },
    total: item.totalStudents,
    placed: item.placedStudents,
    notPlaced: item.notPlaced,
    placementPercentage: item.placementPercentage,
    unplacedPercentage: item.unplacedPercentage
  }));

  // 10. Batch-wise tracking summary (every batch year)
  const appCountByBatch = new Map(
    (batchApplications || []).map((b) => [Number(b._id), b.applications || 0])
  );
  const resultByBatch = new Map(
    (batchResults || []).map((b) => [Number(b._id), b])
  );
  const batchMap = new Map();

  departmentReport.forEach((d) => {
    const y = Number(d.year);
    if (!Number.isFinite(y)) return;
    const entry = batchMap.get(y) || {
      year: y,
      departmentsCount: 0,
      totalStudents: 0,
      placedStudents: 0,
      notPlaced: 0,
    };
    entry.departmentsCount += 1;
    entry.totalStudents += d.totalStudents || 0;
    entry.placedStudents += d.placedStudents || 0;
    entry.notPlaced += d.notPlaced || 0;
    batchMap.set(y, entry);
  });

  const batchReport = Array.from(batchMap.values())
    .map((b) => {
      const resInfo = resultByBatch.get(b.year) || {};
      const companies = (resInfo.companies || []).filter(Boolean);
      return {
        ...b,
        placementPercentage: b.totalStudents
          ? Number(((b.placedStudents / b.totalStudents) * 100).toFixed(2))
          : 0,
        applications: appCountByBatch.get(b.year) || 0,
        selectedOffers: resInfo.selectedOffers || 0,
        highestPackage: resInfo.highestPackage || 0,
        avgPackage: resInfo.avgPackage ? Number(resInfo.avgPackage.toFixed(2)) : 0,
        companiesHiredCount: companies.length,
        companiesHired: companies,
      };
    })
    .sort((a, b) => b.year - a.year);

  // 11. Final API response
  res.json({
    success: true,

    currentYear,
    previousYear,
    availableYears: (distinctYears || [])
      .filter((y) => Number.isFinite(Number(y)))
      .sort((a, b) => b - a),

    byDepartment,
    byCompany,

    packageStats: pkg[0] || {
      highest: 0,
      average: 0,
      lowest: 0
    },

    byStatus,

    departmentReport,
    batchReport,
    yearComparison,

    companyTracking
  });

}));

// ── Student dashboard ─────────────────────────────────────────────
router.get('/student', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  if (!student) return res.status(404).json({ message: 'Profile not found.' });

  const now = new Date();
  const [jobs, apps, interviews] = await Promise.all([
    Job.find({ status: { $in: ['Open', 'Expired'] } }).lean(),
    Application.find({ student: student._id }).lean(),
    Interview.find({ student: student._id, status: 'Scheduled' })
      .populate({ path: 'job', select: 'title company', populate: { path: 'company', select: 'name' } })
      .sort({ date: 1 })
      .lean(),
  ]);

  const appliedIds = new Set(apps.map((a) => String(a.job)));
  const eligibleJobs = jobs.filter((j) => checkEligibility(student, j).eligible && j.status === 'Open');
  const byStatus = {};
  apps.forEach((a) => { byStatus[a.status] = (byStatus[a.status] || 0) + 1; });

  res.json({
    profileCompletion: student.profileCompletion,
    placementStatus: student.placementStatus,
    placedCompany: student.placedCompany,
    openJobs: jobs.filter((j) => j.status === 'Open').length,
    eligibleJobs: eligibleJobs.length,
    notAppliedEligible: eligibleJobs.filter((j) => !appliedIds.has(String(j._id))).length,
    applications: apps.length,
    byStatus,
    upcomingInterviews: interviews.filter((i) => new Date(i.date) >= new Date(now.toDateString())).length,
    scheduledInterviews: interviews,
  });
}));

module.exports = router;